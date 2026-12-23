// The status screen, `system/statusScreen` (docs/system-apps.md): what an ESP32
// frame shows when it has no scene to show, and while its setup hotspot is up.
// A system app: an ordinary JSX app whose interpreter is in the system runtime,
// so it draws whatever a scene did to the JS heap. A runtime that cannot run it
// leaves the firmware its lines of plain text (fos_status_screen.c).
//
// The facts are the host's, `app.frame.status` (the firmware's
// fos_status_info_t, embedded_scene.nim); every word here is the app's:
//
//   [mark]  FrameOS
//           Waiting for the backend to deploy a scene.
//
//   Name         kitchen
//   Device       EPD_7in5_V2 · 800×480
//   Network      10.0.0.5
//   Managed via  self-hosted backend (http://10.0.0.2:8989)
//   Frame        http://10.0.0.5/
//
//   No scenes installed yet.
//
//   [Settings]                                   FrameOS v2026.12.6
//
// Black on white on every panel, as the screen it replaced was. Every size is
// a share of the panel's shorter edge, and the whole block shrinks when the
// rows would not fit: the screen never cuts a row in half. Settings shows
// where somebody can tap and the frame offers its page.
//
// With `status.hotspot` it is the setup hotspot's screen instead: the code a
// phone's camera joins the hotspot by, with the network's name and password
// and the setup page's address as words. One code: a phone that joins is sent
// to the setup page by the portal itself. White on black on an LCD, black on
// white on e-paper, the code on white either way: not every phone reads a
// light-on-dark one. The firmware draws it once, as no render: no picture of
// it is kept or sent anywhere (fos_client.c show_portal_screen).
//
// The scene is laid out at render scale 1 (its scene.json): the panel's own
// pixels, so a module of the code is a whole number of them.

// The FrameOS mark (frameos/utils/status_screen/frameos_mark.svg, its paths as
// the Pi's build compacts them): the frame, then the three squares.
const MARK = [
  'M388.75 460.46C384.76 462.13 369.64 462.47 364.79 461.01 360.5 459.72 356.38 456.33 354.64 452.64 353.18 449.58 353.01 436.04 352.9 312.76 352.9 307.02 352.89 301.51 352.89 296.23 352.78 181.27 352.77 174.44 356.15 170.48 356.51 170.05 356.92 169.65 357.37 169.15 357.86 168.62 358.15 168.14 358.51 167.71 361.58 163.98 369.18 163.98 544.77 164 557.1 164 570.26 164 584.3 164L803.7 164 807.1 166.27C812.7 170.01 814 173.86 814 186.79 814 200 812.44 204.32 806.28 208.15L802.5 210.5 603.55 210.76 404.61 211.02 402.3 213.18 400 215.35 399.98 331.42C399.96 441.92 399.87 447.69 398.12 451.5 395.93 456.26 393.7 458.39 388.75 460.46ZM806.8 703.75L802.65 706.5 714.07 706.67C665.36 706.77 624.28 706.48 622.79 706.02 613.65 703.23 610.04 696.72 610.04 683 610.04 671.38 611.9 666.47 617.63 662.9L621.5 660.5 766.5 659.5 767 576.5C767.36 516.24 767.82 492.95 768.66 491.5 772.64 484.62 779.01 482 791.76 482 804.16 482 809.19 484.14 812.72 490.94L815.04 495.39 814.77 594.94C814.75 602.7 814.73 609.88 814.72 616.52 814.55 689.47 814.53 698.03 810.31 701.51 809.37 702.29 808.21 702.82 806.8 703.75Z',
  'M535.62 632.44C532.93 634.45 531.56 634.51 483.68 634.78L434.5 635.06 430 632.78C426.79 631.15 424.89 629.29 423.38 626.29 421.3 622.18 421.25 621.11 421.38 576.79 421.49 534.75 421.63 531.28 423.33 528.5 424.34 526.85 426.37 524.6 427.83 523.5 430.41 521.57 432.28 521.49 482.19 521.22L533.87 520.95 537.42 524.07C539.38 525.78 541.46 528.83 542.04 530.84 542.75 533.27 543.01 549.7 542.81 579.68 542.51 623.5 542.44 624.94 540.44 627.62 539.3 629.13 537.13 631.3 535.62 632.44Z',
  'M667.1 511.73L663.7 514 613.6 514C565.37 513.99 563.38 513.92 560.24 512.01 558.45 510.91 556.09 508.55 554.99 506.76 553.09 503.63 553.01 501.64 553 457.7L553 454.33C553 416.52 553 410.02 556.2 406.23 556.95 405.34 557.89 404.59 559.04 403.62L562.15 401 613.13 401C614.74 401 616.32 401 617.84 401 659.65 401 666.93 400.99 670.02 404.59 670.78 405.48 671.28 406.59 671.99 407.98 673.92 411.76 674 413.82 674 457.21L674 458.9C674 498.25 674 505.5 670.38 509.24 669.51 510.14 668.44 510.84 667.1 511.73Z',
  'M801.8 395.1C798.29 396.89 795.22 397 747.79 396.98 700.36 396.96 697.26 396.85 693.27 395.04 690.83 393.93 688.19 391.72 687.02 389.81 685.08 386.62 685.01 384.87 685 339.98L685 336.92C685 297.93 685 290.41 688.76 286.81 689.75 285.86 691.01 285.18 692.6 284.27 696.49 282.04 696.57 282.03 747.35 282.02 748.87 282.02 750.36 282.02 751.8 282.01 793.93 282 801.52 281.99 805.09 285.78 806 286.75 806.65 287.95 807.53 289.47L810 293.68 810 339.45C810 385.02 809.99 385.25 807.76 389.22 806.44 391.56 803.98 393.99 801.8 395.1Z',
]
const BRAND = ['#1c7c66', '#8baa3a', '#c8a247']
const ROUND_INSET = 12 // panel_shape.RoundInset: how far in from a round panel's rim it stays
// How far in from both edges a box at a corner keeps clear of glass whose
// corners are rounded off `r` round (context.cornerRadius, panel_shape.nim).
const cornerInset = (r) => Math.ceil(r * 0.35)
const QUIET = 2 // modules of white around the code
// The code's side at most: a phone reads a bigger one no better.
const CODE_MAX = 512
// The label column, in the rows' letters: "Managed via" in the built-in face
// (5.72) and the space after it.
const LABELS = 6.92

const div = (a, b) => Math.trunc(a / b)
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi)
const px = (name, v) => ` ${name}-[${Math.round(v * 10) / 10}px]`
// From one line of wrapped text to the next: the built-in face's own line
// height (1.149 em), on whole pixels as the Nim drawing set it.
const pitch = (size) => Math.round(size * 1.149)

// `squares`: the three in the brand's colors, else in the text's like the frame.
const mark = (height, squares) => (
  <svg
    className={`shrink-0${px('w', Math.max(Math.round((height * 464) / 544), 8))}${px('h', Math.max(Math.round(height), 8))}`}
    viewBox="0 0 464 544"
  >
    <g transform="translate(-352 -164)">
      {MARK.map((d, i) => (
        <path d={d} fill={i && squares ? BRAND[i - 1] : 'currentColor'} />
      ))}
    </g>
  </svg>
)

// ------------------------------------------------------------ the status screen

// The rows, the line under the wordmark and the corner, from the host's facts.
function words(s, width, height) {
  const ip = s.ip || ''
  const cloud = s.cloudUrl || ''
  const state = cloud ? s.cloudState : ''
  let host = cloud
  for (const scheme of ['https://', 'http://']) if (host.startsWith(scheme)) host = host.slice(scheme.length)
  host = host.split('/')[0]
  const managed =
    state === 'enrolled'
      ? `FrameOS Cloud (${host}, ${s.cloudConnected ? 'connected' : 'disconnected'})`
      : state === 'pending'
        ? `FrameOS Cloud (${host}, enrolling)`
        : state === 'error'
          ? `FrameOS Cloud (${host}, enrollment failed)`
          : s.backendUrl
            ? `self-hosted backend (${s.backendUrl})`
            : 'standalone (no server configured)'
  const rows = [
    ['Name', s.name || 'Unnamed frame'],
    ['Device', `${s.device || 'unknown panel'} · ${width}×${height}`],
    ['Network', ip || 'not connected'],
    ['Managed via', managed],
  ]
  if (ip) rows.push(['Frame', `http://${ip}/`])
  const line =
    s.touch && !ip
      ? 'Not on Wi-Fi. Open Settings to connect.'
      : state === 'enrolled'
        ? s.cloudConnected
          ? 'Connected to FrameOS Cloud. Add a scene from the workspace to get started.'
          : 'Enrolled with FrameOS Cloud. Connecting…'
        : state === 'pending'
          ? 'Enrolling with FrameOS Cloud…'
          : state === 'error'
            ? 'FrameOS Cloud enrollment failed. Provision a new claim token.'
            : s.backendUrl
              ? 'Waiting for the backend to deploy a scene.'
              : 'No scenes installed yet.'
  return { rows, line, corner: s.version ? 'FrameOS v' + s.version : 'FrameOS' }
}

function statusScreen(app, s, width, height, corners) {
  const round = !!app.frame.round
  const unit = Math.min(width, height)
  // Round: the square inside the circle (1 - 1/sqrt 2, halved). Rounded
  // corners: far enough in that nothing in a corner is off the glass.
  const pad = Math.round(round ? unit * 0.147 : Math.max(16, unit * 0.06, cornerInset(corners)))
  const innerW = width - 2 * pad
  const innerH = height - 2 * pad
  const w = words(s, width, height)
  const values = w.rows.map((row) => row[1])
  // A touch screen opens the frame's own page from here, while the frame
  // offers one. No Scenes button: a frame with a scene to list shows it.
  const settings = !!s.touch && !!app.frame.framePage
  // A finger's height: a ninth of the shorter edge, 40 px at least.
  const button = Math.max(div(unit, 9), 40)
  // Everything hangs off the mark's height; `shrink` pulls the whole block
  // down when the rows would run past the bottom.
  let shrink = 1
  let m
  for (let tries = 0; ; tries++) {
    const mh = clamp(unit * 0.16, 32, 400) * shrink
    const row = Math.max(mh * 0.26, 9)
    m = {
      mh,
      head: Math.max(mh * 0.62, 12),
      line: Math.max(mh * 0.3, 10),
      row,
      corner: Math.max(row * 0.8, 8),
      gap: row * 1.2,
      labels: Math.round(row * LABELS),
      rowClass: `${px('text', row)}${px('leading', pitch(row))}`,
    }
    // A value wider than its column wraps (a tall panel, a long cloud host):
    // the row grows with it. Half a letter of air a row, above and below.
    m.heights = frameos
      .measureText(values, { className: m.rowClass, width: Math.max(innerW - m.labels, 10) })
      .map((h) => h + row * 0.5)
    let total = Math.max(mh, m.head * 1.25 + m.line * 1.5) + m.gap
    for (const h of m.heights) total += h
    total += m.gap + row * 1.4 + m.gap + m.corner * 1.4
    if (settings) total += m.gap + button
    if (total <= innerH || shrink <= 0.3 || tries >= 12) break
    shrink *= 0.85
  }
  // The line under the wordmark may wrap; the rows start below whichever is
  // taller, the mark or the words beside it.
  const markW = Math.max(Math.round((m.mh * 464) / 544), 8)
  const beside = Math.round(m.mh * 0.3)
  const lineClass = `${px('text', m.line)}${px('leading', pitch(m.line))}`
  const lineH =
    Math.max(
      frameos.measureText([w.line], { className: lineClass, width: Math.max(innerW - markW - beside, 10) })[0],
      m.line * 1.3
    ) +
    m.line * 0.2
  const header = Math.max(m.mh, m.head * 1.25 + lineH)
  // Rows and the note stop above the corner and the button: none is cut.
  let bottom = height - pad - m.corner * 1.4
  let buttonTop = 0
  if (settings) {
    buttonTop = Math.trunc(bottom - m.gap * 0.5 - button)
    bottom = buttonTop - m.gap * 0.5
  }
  let y = pad + header + m.gap
  const rows = []
  for (let i = 0; i < w.rows.length && y + m.heights[i] <= bottom; i++) {
    y += m.heights[i]
    rows.push(
      <div className={`flex${m.rowClass}${px('py', m.row * 0.25)}`}>
        <div className={`shrink-0${px('w', m.labels)}`}>{w.rows[i][0]}</div>
        <div className="flex-1 min-w-0">{w.rows[i][1]}</div>
      </div>
    )
  }
  const note = y + m.gap + m.row * 1.4 <= bottom
  const open = () => {
    frameos.dispatch('sceneSettings', { page: 'frame' })
    return false
  }
  return (
    <div className="w-full h-full bg-white text-black">
      <div className={`absolute flex flex-col${px('left', pad)}${px('top', pad)}${px('w', innerW)}`}>
        <div className={`flex items-center${px('gap', beside)}${px('h', header)}${px('mb', m.gap)}`}>
          {mark(m.mh, false)}
          <div className="flex flex-col flex-1 min-w-0">
            <div className={`${px('text', m.head)} leading-[1.25]`}>FrameOS</div>
            <div className={`${lineClass}${px('h', lineH)}`}>{w.line}</div>
          </div>
        </div>
        {rows}
        {note && <div className={`${px('text', m.row)} leading-[1.4]${px('mt', m.gap)}`}>No scenes installed yet.</div>}
      </div>
      {settings && (
        <div
          className={`absolute flex ${round ? 'justify-center' : 'justify-start'}${px('left', pad)}${px('top', buttonTop)}${px('w', innerW)}${px('h', button)}`}
        >
          <div
            className={`flex items-center shrink-0 whitespace-nowrap border-2 border-black${px('px', button / 2)}${px('rounded', button * 0.2)}${px('text', button * 0.4)}`}
            onClick={open}
          >
            Settings
          </div>
        </div>
      )}
      <div className={`absolute text-right${px('left', pad)}${px('bottom', pad)}${px('w', innerW)}${px('text', m.corner)} leading-[1.4]`}>
        {w.corner}
      </div>
    </div>
  )
}

// ------------------------------------------------------- the hotspot's screen

// `WIFI:T:WPA;S:…;P:…;;` (`T:nopass` without a passphrase), with `\ ; , : "`
// escaped, as the Pi's hotspot scene writes it.
function joinCode(ssid, pass) {
  const esc = (text) => {
    let out = ''
    for (const c of text) out += ('\\;,:"'.includes(c) ? '\\' : '') + c
    return out
  }
  return pass ? `WIFI:T:WPA;S:${esc(ssid)};P:${esc(pass)};;` : `WIFI:T:nopass;S:${esc(ssid)};;`
}

// The sizes, for a code `modules` wide (0: none) and `lines` of words. The
// code gets the room first: beside its words on a wide panel, over them on a
// tall or square one, a header above both where the panel is large enough for
// one. On a round panel everything stays in a rectangle inside its circle, the
// one that is as wide as the code. If no code a phone reads fits (under two
// pixels a module), `code` is 0 and the words stand alone.
function plan(width, height, modules, lines, round, corners) {
  let small = Math.min(width, height)
  // A round panel's circle, its bezel kept clear, and the square inside it.
  const across = small - 2 * ROUND_INSET
  if (round) small = div(across * 70, 99)
  const p = {
    w: 0,
    h: 0,
    pad: Math.max(2, div(small, 20), cornerInset(corners)),
    text: clamp(div(small * 45, 1000), 8, 44),
    mark: small >= 240 ? clamp(div(small, 10), 24, 140) : 0,
    wide: !round && width * 20 >= height * 23,
    code: 0,
  }
  p.w = width - 2 * p.pad
  p.h = height - 2 * p.pad
  // What stands over and under the code: the header, and the words when they
  // are not beside it.
  let rest = p.mark > 0 ? p.mark + p.pad : 0
  if (!p.wide) rest += lines * div(p.text * 5, 4) + p.pad
  let side = p.wide ? Math.min(p.h - rest, div(p.w * 55, 100)) : Math.min(p.w, p.h - rest)
  if (round) {
    // side² + (side + rest)² = across²: its corners on the circle.
    side = div(Math.trunc(Math.sqrt(Math.max(2 * across * across - rest * rest, 0))) - rest, 2)
    p.w = side
    p.h = side + rest
  }
  const unit = modules > 0 ? div(Math.min(side, CODE_MAX), modules + 2 * QUIET) : 0
  if (unit >= 2) {
    p.code = unit * (modules + 2 * QUIET)
    // The words have the column beside the code: as large as a line of
    // twenty letters (the password's) fits there.
    if (p.wide) p.text = clamp(div(p.w - p.code - p.pad, 12), 8, 44)
  }
  return p
}

function hotspotScreen(app, hotspot, width, height, corners) {
  const dark = !app.frame.paper
  const ssid = hotspot.ssid || 'FrameOS'
  const pass = hotspot.password || ''
  const qr = frameos.qr(joinCode(ssid, pass))
  // The words: what the code says, and where the setup page is.
  const lines = ['Wi-Fi: ' + ssid]
  if (pass) lines.push('Password: ' + pass)
  lines.push(`http://${hotspot.ip || '192.168.4.1'}/`)
  const p = plan(width, height, qr ? qr.size : 0, lines.length, !!app.frame.round, corners)
  const box = qr ? qr.size + 2 * QUIET : 0
  // Words alone start at the top: what does not fit is the last of them.
  return (
    <div className={`flex items-center justify-center w-full h-full ${dark ? 'bg-black text-white' : 'bg-white text-black'}`}>
      <div className={`flex flex-col items-center${p.code ? ' justify-center' : ''}${px('w', p.w)}${px('h', p.h)}${px('gap', p.pad)}`}>
        {p.mark > 0 && (
          <div className={`flex items-center${px('gap', div(p.mark * 3, 10))}`}>
            {mark(p.mark, dark)}
            <div className="flex flex-col">
              <div className={`leading-[1.2]${px('text', div(p.mark * 62, 100))}`}>FrameOS</div>
              <div className={`leading-[1.3]${px('text', div(p.mark * 3, 10))}`}>Set up Wi-Fi with your phone</div>
            </div>
          </div>
        )}
        <div
          className={`${p.wide ? 'flex items-center' : 'flex flex-col items-center text-center'} leading-[1.25]${px('gap', p.pad)}${px('text', p.text)}`}
        >
          {p.code > 0 && (
            <svg className={`shrink-0${px('w', p.code)}${px('h', p.code)}`} viewBox={`${-QUIET} ${-QUIET} ${box} ${box}`}>
              <rect x={-QUIET} y={-QUIET} width={box} height={box} fill="#fff" />
              <path d={qr.path} fill="#000" />
            </svg>
          )}
          <div>
            {lines.map((line) => (
              <div>{line}</div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

export function get(app, context) {
  const width = context.targetWidth || context.imageWidth || app.frame.width
  const height = context.targetHeight || context.imageHeight || app.frame.height
  const status = app.frame.status || {}
  // Glass with rounded corners (none in a window or a layout's hole).
  const corners = context.cornerRadius || 0
  return status.hotspot
    ? hotspotScreen(app, status.hotspot, width, height, corners)
    : statusScreen(app, status, width, height, corners)
}
