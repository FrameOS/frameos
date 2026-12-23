// A pocket reader's own layout (the reTerminal Sticky, the XTEINK X4 Pro: BOARDS
// below; any other board too, held any way up, its keys read off its event
// map): a thin bar along the top of every scene
// (the time, the date, the signal, the battery), and around the scene list a
// home screen with the same, big, and how to get around: what each key does
// and the swipes, read off the frame's event map (a tablet's, with no keys, has
// the swipes alone). One header that shrinks:
// big over the list, a line over a scene, none over a scene that asks for the
// whole glass (a reader's "Full screen"). Swipe up from the bottom for the
// scene list, down from the top for the settings, in from a side for the
// scene's back and forward. The settings (the scene's, the frame's, the
// layout's) hang from the bar: it stays over them with no rule under it, as
// if they were pulled down out of it. The other look: nothing, the scene on
// the whole glass. What it shows, and what the Action key does for the
// layout, are its settings.
// Black on white, or white on black (the "Colors" setting, put in place at
// the start of each render). Like the panel by default: black on white on
// e-paper, which updates in part, and there a screen mostly black ghosts far
// more; white on black on glass that lights (the Mosaico, an LCD), as the
// scene list is there. The rules between the parts are 2 px of ink on paper,
// which stays crisp in black and white, and on lit glass a thin grey, as the
// list's own: a bright line there is harsh.
let INK = '#000000'
let GREY = '#555555'
let PAPER = '#ffffff'
let RULE = '#000000'
let THICK = true
const rule = (side) => `border-${side}${THICK ? '-2' : ''} border-[${RULE}]`

const pad = (n) => String(n).padStart(2, '0')

// The layout's settings as it uses them. A switch comes as true / false or as
// its text, and is on until it is turned off.
const on = (value) => value !== false && value !== 'false'
const SIZES = { small: 0.85, normal: 1, large: 1.2 }
function settingsOf(state) {
  return {
    home: on(state.home),
    refresh: on(state.refresh),
    date: on(state.date),
    swipes: on(state.swipes),
    signal: on(state.signal),
    battery: on(state.battery),
    clock: state.clock === '12' || state.clock === 'off' ? state.clock : '24',
    colors: state.colors === 'light' || state.colors === 'dark' ? state.colors : 'panel',
    scale: SIZES[state.size] || 1,
  }
}
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October',
  'November', 'December']

// What the frame's own event map says on a Sticky, for a frame that has none
// to tell (the preview): BOARD_KEYS.seeed_reterminal_sticky.eventMap, copied
// from frontend/src/generated/boardKeys.gen.ts
// (frameos/tools/generate_board_keys.py, docs/buttons.md), since a scene
// imports nothing of the repository's. The Action key held talks, the arrows
// held walk the scenes (by role, so they turn with the frame), UP and DOWN
// held together lock the screen, and the edge swipes.
const STICKY_MAP = [
  { event: 'button', match: { label: 'AI', action: 'longPress' }, emit: 'voiceChat', as: {} },
  { event: 'button', match: { role: 'prev', action: 'longPress' }, emit: 'setCurrentScene', as: { direction: 'prev' } },
  { event: 'button', match: { role: 'next', action: 'longPress' }, emit: 'setCurrentScene', as: { direction: 'next' } },
  { event: 'button', match: { label: 'DOWN+UP', action: 'longPress' }, emit: 'screenLock', as: { keys: [[0.26, 0], [0.38, 0]] } },
  { event: 'edgeSwipe', match: { edge: 'right' }, emit: 'forward', as: {} },
  { event: 'edgeSwipe', match: { edge: 'left' }, emit: 'back', as: {} },
  { event: 'edgeSwipe', match: { edge: 'bottom' }, emit: 'sceneSwitcher', as: {} },
  { event: 'edgeSwipe', match: { edge: 'top' }, emit: 'sceneSettings', as: {} },
]
// The boards whose keys it knows: what their keys are called and where they
// point (the presets' EMBEDDED_BOARD_KEYS). `keys` is every label the board
// has. `action` is the key a hand finds, the contract's `primary`: pressed,
// go; held, what the map says. The layout listens to it too: a press, where
// the map leaves the press to the scene, draws the picture again. `points` is
// where an arrow key points on the panel unturned, the one that is `prev` as
// the board is held first; `menu` is a Home key, where there is one, and
// `hidden` how many rows at the top to leave blank, held that way, for a case
// that covers the first of them. The two pocket readers it is made for are in
// `settings.devices` too; another board is another entry here, and in
// `settings.devices` only when the layout is made for it.
const BOARDS = [
  // The Sticky, held upright (its 800x480 panel turned 270). Seeed prints AI on
  // the Action key, and AI stays its label in the event map.
  { keys: ['AI', 'UP', 'DOWN'], action: 'AI', actionName: 'Action', points: { UP: [-1, 0], DOWN: [1, 0] } },
  // The XTEINK X4 Pro: the page keys on its long sides, the Home pad under the glass.
  {
    keys: ['POWER', 'LEFT', 'RIGHT', 'HOME'], action: 'POWER', actionName: 'Power',
    points: { LEFT: [0, 1], RIGHT: [0, -1] }, menu: 'HOME', hidden: 4,
  },
  // The ESP-Mosaico: AI, its Action key, and BOOT, its Screen key; no arrows,
  // so the two together are Back.
  { keys: ['AI', 'BOOT'], action: 'AI', actionName: 'Action', points: {} },
]
// The labels the frame's event map names, each once, a pair's two included.
const labelsOf = (map) => [...new Set(map.flatMap((rule) =>
  rule.event === 'button' && rule.match && rule.match.label ? String(rule.match.label).split('+') : []))]
// The board it runs on: the first that has every key the frame's event map
// names; the Sticky where the map names none (the preview); else a board this
// layout does not know, whose keys are the map's labels and nothing more: its
// help says only what the map says of each (a rule by role, a key's role
// unknown, is no key's).
function boardOf(map) {
  const labels = labelsOf(map)
  if (!labels.length) return BOARDS[0]
  return BOARDS.find((board) => labels.every((l) => board.keys.includes(l))) ||
    { keys: labels, action: null, points: {}, unknown: true }
}
// What a key is called: the Action key by its role, a letter or a short name
// as printed (A, AI, OK), any other as a word (Up, Boot, Home).
const keyName = (board, label) =>
  label === board.action ? board.actionName : /^([A-Z0-9]|AI|OK)$/.test(label) ? label : label[0] + label.slice(1).toLowerCase()
// How long a key is held before it is a hold (buttons.longPressMs).
const HOLD_MS = 1000

// A key's role as the frame hears it (docs/buttons.md): the Action key is
// `primary`, a Home key `menu`, and an arrow is `next` where it points to the
// right or the bottom of the picture as the frame hangs, else `prev`
// (input_state.nim `facing`; a flip, which a layout is not told, aside). UP
// and DOWN are up and down in the portrait a Sticky is held in, 270 degrees
// from its panel, so unturned UP is to the left of DOWN: at 270 UP is prev and
// DOWN next; held the other way up (90) the other way round.
function roleOf(board, label, rotate) {
  const p = board.points[label]
  if (!p) return label === board.menu ? 'menu' : 'primary'
  const [x, y] = { 90: [p[1], -p[0]], 180: [-p[0], -p[1]], 270: [-p[1], p[0]] }[rotate] || p
  return (Math.abs(x) >= Math.abs(y) ? x > 0 : y > 0) ? 'next' : 'prev'
}
const turnOf = (frame) => ((Number(frame.rotate) || 0) % 360 + 360) % 360
// The rows left blank over the bar and the home screen.
const hiddenTop = (frame) => (turnOf(frame) === 270 && boardOf(eventMap(frame)).hidden) || 0

// What the frame's event map makes of a key, in a word. Under an arrow that
// already says which way, a scene change is just "Scene".
function said(rule) {
  switch (rule.emit) {
    case 'setCurrentScene': return 'Scene'
    case 'voiceChat': return 'Talk'
    case 'sceneSwitcher': return 'Scenes'
    case 'sceneSettings': return 'Settings'
    case 'toggleScreen': return 'Screen off'
    case 'toggleLight': return 'Light'
    case 'screenLock': return 'Lock'
    case 'render': return 'Refresh'
    case 'back': return 'Back'
    case 'forward': return 'Forward'
    default: return rule.emit ? String(rule.emit) : null
  }
}
// The rule of the frame's map that takes a press (`action`: press, longPress),
// the first whose every match value the press carries, as the dispatcher reads
// them (event_map.nim): a rule names a key by its label or by its role.
function ruleFor(map, press) {
  return map.find((rule) => rule.event === 'button' && rule.match &&
    Object.keys(rule.match).every((key) => String(rule.match[key]) === String(press[key])))
}
const keyRule = (map, board, label, action, rotate) =>
  ruleFor(map, { label, role: roleOf(board, label, rotate), action })
// Two keys pressed together: the Back key of a board that has none, where the
// map binds a `back` by role (docs/buttons.md).
const bothRule = (map, action) => ruleFor(map, { role: 'back', action })
const swipeRule = (map, edge) => map.find((rule) => rule.event === 'edgeSwipe' && rule.match && rule.match.edge === edge)
const eventMap = (frame) => (Array.isArray(frame.eventMap) ? frame.eventMap : STICKY_MAP)

// The scene list is showing (built in, its id `system/sceneSwitcher`).
const listShows = (frame) => frame.systemScene === true && String(frame.sceneId || '').startsWith('system/sceneSwitcher')
// The settings are showing (built in, `system/sceneSettings`): the scene's,
// the frame's or the layout's page.
const settingsShow = (frame) =>
  frame.systemScene === true && String(frame.sceneId || '').startsWith('system/sceneSettings')

// The Action key's press draws the picture again, where the frame's map
// leaves the press to the scene and the owner has not turned it off. The
// layout hears the key's edges (`gpio`), never its `button`: a layout that
// listens for `button` makes every scene it wraps one that does, and such a
// scene's arrows are no longer its forward and back (docs/buttons.md). A press
// is the key let go before it is a hold, with no other key moving meanwhile
// (two keys are Back).
let pressing = false
let alone = true
export function onEvent(app, context) {
  const edge = context.payload || {}
  if (context.event !== 'gpio') return false
  const map = eventMap(app.frame)
  const board = boardOf(map)
  if (edge.label !== board.action) {
    if (pressing) alone = false
    return false
  }
  if (edge.action === 'down') {
    pressing = alone = true
    return false
  }
  const press = edge.action === 'up' && alone && !edge.claimed && !(Number(edge.durationMs) >= HOLD_MS)
  pressing = false
  alone = true
  if (!press || app.frame.systemScene || !settingsOf(app.state).refresh) return false
  const taken = ['press', 'doublePress', 'triplePress'].some((action) =>
    keyRule(map, board, board.action, action, turnOf(app.frame)))
  if (!taken) frameos.dispatch('render')
  return false
}

// The Wi-Fi signal as a fan of four, the dot and three arcs: the strength
// solid, the rest a hairline down the middle of its arc. One ink, crisp on
// e-paper. Hairlines alone and a line through them on no network (`rssi` null);
// nothing on a frame that cannot tell (the preview, a Pi).
const WIFI_FAN = [
  { band: 'M12 20L9.525 17.525A3.5 3.5 0 0 1 14.475 17.525Z' },
  {
    band: 'M6.697 14.697A7.5 7.5 0 0 1 17.303 14.697L15.536 16.464A5 5 0 0 0 8.464 16.464Z',
    line: 'M7.581 15.581A6.25 6.25 0 0 1 16.419 15.581',
  },
  {
    band: 'M3.868 11.868A11.5 11.5 0 0 1 20.132 11.868L18.364 13.636A9 9 0 0 0 5.636 13.636Z',
    line: 'M4.752 12.752A10.25 10.25 0 0 1 19.248 12.752',
  },
  {
    band: 'M1.04 9.04A15.5 15.5 0 0 1 22.96 9.04L21.192 10.808A13 13 0 0 0 2.808 10.808Z',
    line: 'M1.924 9.924A14.25 14.25 0 0 1 22.076 9.924',
  },
]
function Signal({ rssi, u, color }) {
  if (rssi === undefined) return null
  const level = rssi === null ? 0 : rssi >= -55 ? 4 : rssi >= -65 ? 3 : rssi >= -75 ? 2 : 1
  const w = Math.round(u * 4.6)
  return (
    <svg viewBox="0 8 24 13" width={w} height={Math.round((w * 13) / 24)}>
      {WIFI_FAN.map((arc, i) =>
        i < level ? <path d={arc.band} fill={color} /> : <path d={arc.line || arc.band} fill="none" stroke={color} strokeWidth={1} />,
      )}
      {level ? null : <path d="M5 20L19 9" fill="none" stroke={PAPER} strokeWidth={5} />}
      {level ? null : <path d="M5 20L19 9" fill="none" stroke={color} strokeWidth={2} />}
    </svg>
  )
}

// A bolt, over the battery while it takes charge (`app.frame.batteryCharging`,
// undefined on a frame that cannot tell): taller than the battery, with a rim
// of the paper's color, so it stands out of a full one and an empty one.
const BOLT = 'M14 1L4 13.5H10.5L9 23L20 9.5H13Z'
function Battery({ percent, charging, u, color }) {
  if (typeof percent !== 'number') return null
  const w = Math.round(u * 5)
  const h = Math.round(u * 2.6)
  const line = Math.max(1, Math.round(u * 0.3))
  const bolt = Math.round(u * 4.4)
  const inner = Math.max(0, Math.round((w - 4 * line) * Math.min(100, Math.max(0, percent)) / 100))
  return (
    <div className="relative flex items-center gap-[3px]">
      <div className={`flex items-center w-[${w}px] h-[${h}px] p-[${line}px] border-[${line}px] border-[${color}] rounded-[${line * 2}px]`}>
        <div className={`h-full w-[${inner}px] bg-[${color}]`} />
      </div>
      <div className={`w-[${line * 2}px] h-[${Math.round(h / 2.5)}px] bg-[${color}]`} />
      <span className={`pl-[${line * 2}px] text-[${Math.round(u * 3)}px] font-semibold`}>{`${percent}%`}</span>
      {charging === true ? (
        <div className={`absolute left-0 top-0 bottom-0 w-[${w}px] flex items-center justify-center`}>
          <svg viewBox="0 0 24 24" width={bolt} height={bolt}>
            <path d={BOLT} fill="none" stroke={PAPER} strokeWidth={4} strokeLinejoin="round" />
            <path d={BOLT} fill={color} />
          </svg>
        </div>
      ) : null}
    </div>
  )
}

// The time, as the "Time" setting says; null for none.
function clock(now, format) {
  if (format === 'off') return null
  if (format === '12') return `${now.getHours() % 12 || 12}:${pad(now.getMinutes())}${now.getHours() < 12 ? 'am' : 'pm'}`
  return `${pad(now.getHours())}:${pad(now.getMinutes())}`
}

// A tap on a part of the bar: pressed on it and let go on it. Pointer
// handlers, not an onClick: an element with an onClick is a stop of the keys'
// ring (docs/jsx-ui.md "Keys"), and the bar's two would take the arrows from
// every scene with nothing to press, whose Up and Down are its back and
// forward. The keys have the same places on their holds and the swipes.
let tapping = ''
const tap = (part, act) => ({
  onPointerDown: () => {
    tapping = part
    return false
  },
  onPointerUp: (e) => {
    const on = tapping === part && !(e.localX < 0 || e.localY < 0 || e.localX >= e.width || e.localY >= e.height)
    tapping = ''
    if (on) act()
    return false
  },
})

// What a key does, in a word: go, back, home.
function actionSaid(rule, set) {
  if (rule.emit === 'sceneSwitcher') return set.home ? 'home' : 'scenes'
  return said(rule).toLowerCase()
}

// What the keys do, of a board that has them.
function keyLines(map, set, rotate) {
  const board = boardOf(map)
  const lines = []
  // A key's press and its hold, as the map has them: "press: x · hold: y".
  const phrases = (label) => {
    const out = []
    for (const [verb, gesture] of [['press', 'press'], ['hold', 'longPress']]) {
      const rule = keyRule(map, board, label, gesture, rotate)
      if (rule) out.push(`${verb}: ${actionSaid(rule, set)}`)
    }
    return out
  }
  // The Action key: pressed, the scene's (what is picked opens, and the
  // layout draws the picture again), unless the map binds it; held, the map's.
  if (board.action) {
    const action = []
    const pressed = keyRule(map, board, board.action, 'press', rotate)
    action.push(`press: ${pressed ? actionSaid(pressed, set) : 'go'}`)
    const held = keyRule(map, board, board.action, 'longPress', rotate)
    if (held) action.push(`hold: ${actionSaid(held, set)}`)
    lines.push({ key: board.actionName, text: action.join(' · ') })
  }
  // The arrows: here they move through the list, and held they move it a
  // page, whether the map makes the hold a scene back or on (the list takes a
  // scene direction as a screenful, scene.nim; in a scene that hold changes
  // the scene) or leaves it to the scene (the X4 Pro's page keys). Which way
  // is the arrow's, so it is not said, and each phrase fits the column beside
  // the list.
  const [first, second] = Object.keys(board.points)
  if (second) {
    const arrows = ['press: move']
    const firstHeld = keyRule(map, board, first, 'longPress', rotate)
    const secondHeld = keyRule(map, board, second, 'longPress', rotate)
    const walks = (rule) => rule && rule.emit === 'setCurrentScene'
    if (walks(firstHeld) && walks(secondHeld)) {
      arrows.push('hold: page', 'in a scene, hold: change scene')
    } else if (!firstHeld && !secondHeld) {
      arrows.push('hold: page')
    } else {
      for (const [label, rule] of [[first, firstHeld], [second, secondHeld]]) {
        if (rule) arrows.push(`hold ${label.toLowerCase()}: ${walks(rule) ? 'page' : said(rule).toLowerCase()}`)
      }
    }
    lines.push({ key: `${keyName(board, first)}/${keyName(board, second)}`, text: arrows.join(' · ') })
  }
  // Every other key, a line each where the map gives it something to do: a
  // Home key, the Mosaico's Boot, a key of a board this layout does not know.
  for (const label of board.keys) {
    if (label === board.action || board.points[label]) continue
    const words = phrases(label)
    if (words.length) lines.push({ key: keyName(board, label), text: words.join(' · ') })
  }
  // Two keys together, where the map makes them the Back key (a board this
  // layout knows has no Back key of its own; of another it cannot tell), and
  // only for what no other line teaches: on the Mosaico they are back, which
  // the sideways swipe is, and held home, which Boot held is, so nothing.
  const taught = new Set(lines.flatMap((line) => line.text.split(' · ').map((phrase) => phrase.replace(/^[^:]*: /, ''))))
  if (swipeRule(map, 'left') || swipeRule(map, 'right')) taught.add('back')
  const both = []
  if (!board.unknown) {
    const bothPressed = bothRule(map, 'press')
    if (bothPressed && !taught.has(actionSaid(bothPressed, set))) both.push(`press: ${actionSaid(bothPressed, set)}`)
    const bothHeld = bothRule(map, 'longPress')
    if (bothHeld && !taught.has(actionSaid(bothHeld, set))) both.push(`hold: ${actionSaid(bothHeld, set)}`)
  }
  // The pairs the map names (docs/buttons.md), in the keys' order down the side
  // (the map names a pair in byte order: "DOWN+UP"). The screen lock is one
  // phrase, as the column has room for, among the two keys' others; pressed,
  // the lock's pair is the light of a board that has one, and then a line of
  // its own, as is any other pair.
  const pairs = [...new Set(map.flatMap((rule) =>
    rule.event === 'button' && rule.match && String(rule.match.label || '').includes('+') ? [String(rule.match.label)] : []))]
  for (const pair of pairs) {
    const named = pair.split('+').sort((a, b) => board.keys.indexOf(a) - board.keys.indexOf(b))
      .map((label) => keyName(board, label)).join('+')
    const pressed = ruleFor(map, { label: pair, action: 'press' })
    const held = ruleFor(map, { label: pair, action: 'longPress' })
    if (held && held.emit === 'screenLock' && !pressed) both.push(`${named}: lock`)
    else {
      const words = []
      if (pressed) words.push(`press: ${pressed.emit === 'toggleLight' ? 'light' : actionSaid(pressed, set)}`)
      if (held) words.push(`hold: ${held.emit === 'screenLock' ? 'lock' : actionSaid(held, set)}`)
      if (words.length) lines.push({ key: named, text: words.join(' · ') })
    }
  }
  if (both.length) lines.push({ key: board.keys.length === 2 ? 'Both keys' : 'Two keys', text: both.join(' · ') })
  return lines
}

// How to get around, read off the frame's event map, a line each: the Action key,
// the arrows, two keys together, the swipes. The home screen is where this is
// told: nothing on a scene says it (a rail of tabs beside the keys did, and
// was never used).
function helpLines(map, set, rotate, short = false) {
  const lines = map.some((rule) => rule.event === 'button') ? keyLines(map, set, rotate) : []
  const swipes = []
  if (swipeRule(map, 'bottom')) swipes.push(short ? 'up: list' : 'up: this list')
  if (swipeRule(map, 'top')) swipes.push('down: settings')
  if (swipeRule(map, 'left') || swipeRule(map, 'right')) swipes.push(short ? 'sideways: back' : 'sideways: back / forward')
  if (swipes.length) lines.push({ key: 'Swipe', text: swipes.join(' · ') })
  return lines
}

// The scene list, as a home screen: the time and the date over it, the
// battery and the signal, and under it how to get around. Its `shape` is the
// picture's, the way up it is held:
// - `tall` (a pocket reader upright): the time big over the list, the help
//   under it.
// - `square`, or near it (the Mosaico's 480x480, a watch): the list is what
//   such small glass is for, so over it is the bar every scene has (the time,
//   the date, the battery and the signal in one thin row) and under it the
//   help in a few short words that wrap, none at all on glass under 400 px (a
//   watch). The list has 75 % of the Mosaico's height (51 % stacked as on a
//   tall one, 58 % with the time one big row and the help a line a key).
// - `wide` (landscape, a Sticky at 0 or 180): all of that a column on the left
//   and the list the whole height: stacked over and under it, they left the
//   list a single row of tiles of the glass's 480 px (the UX bench,
//   2026-11-27). The column is narrow (31 units, 149 px), its help a phrase a
//   line, so the list beside it is seven tiles across, one short of the whole
//   glass's eight: at 49 units the column was mostly empty and the list six
//   across. In it the help comes right under the date, in letters as big as
//   the column lets it have, and the battery and the signal at its foot (a
//   band of nothing between the date and the help, the UX bench again).
// `inset` keeps the words out of the glass's rounded corners
// (docs/scene-guide.md "Rounded corners"): what is at a corner sits that far
// in from both edges, and on square glass it is 0 and nothing moves.
function Home({ app, u, set, now, shape, inset, ends, lift, small }) {
  const map = eventMap(app.frame)
  const wide = shape === 'wide'
  const square = shape === 'square'
  const time = clock(now, set.clock)
  // How to get around, unless the owner turned that help off; none while the
  // search has the keyboard up, which takes its room.
  const help = set.swipes && !app.frame.typing && !(square && small) ? helpLines(map, set, turnOf(app.frame), square) : []
  if (square) {
    return (
      <div className={`flex flex-col w-full h-full min-w-0 min-h-0 bg-[${PAPER}] text-[${INK}]`}>
        <Strip app={app} u={u} set={set} now={now} ends={ends} lift={lift} home />
        {/* A list that scrolls: half the corners' inset under it is enough. */}
        <div className={`flex flex-col flex-1 min-h-0 pb-[${help.length ? 0 : Math.ceil(inset / 2)}px]`}>
          <yield />
        </div>
        {help.length ? (
          // A key's words after it, the lines wrapped together and centred,
          // clear of the lower corners by the bar's own ends.
          <div className={`flex flex-row flex-wrap justify-center gap-x-[${Math.round(u * 3)}px] gap-y-[${Math.round(u * 0.4)}px] px-[${Math.max(Math.round(u * 3), ends)}px] pt-[${Math.round(u * 1.2)}px] pb-[${Math.max(Math.round(u * 1.2), Math.ceil(inset / 2))}px] ${rule('t')} text-[${Math.round(u * 2.6)}px]`}>
            {help.map((line) => (
              <div className={`flex items-baseline gap-[${Math.round(u)}px] min-w-0`}>
                <span className="shrink-0 font-bold whitespace-nowrap">{line.key}</span>
                <span className={`min-w-0 text-[${GREY}] font-semibold`}>{line.text.replace(/press: /g, '')}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    )
  }
  const pad = Math.max(Math.round(u * (wide ? 2.5 : 4)), inset)
  const timeSize = Math.round(u * (wide ? 8.5 : 13))
  const dateText = wide ? `${DAYS[now.getDay()]}, ${now.getDate()} ${MONTHS[now.getMonth()].slice(0, 3)}`
    : `${DAYS[now.getDay()]}, ${now.getDate()} ${MONTHS[now.getMonth()]}`
  const dateSize = Math.round(u * (time ? (wide ? 3.3 : 3.6) : 6))
  const heading = (
    <div className="flex flex-col flex-1 min-w-0">
      {time ? <span className={`text-[${timeSize}px] font-bold leading-none`}>{time}</span> : null}
      {set.date ? (
        <span className={`text-[${dateSize}px] ${time ? `text-[${GREY}]` : ''} font-semibold ${wide ? '' : 'truncate'} pt-[${Math.round(u)}px]`}>
          {dateText}
        </span>
      ) : null}
      {!time && !set.date ? <span className={`text-[${Math.round(u * 6)}px] font-bold leading-none`}>Scenes</span> : null}
    </div>
  )
  const shown = (set.battery && typeof app.frame.batteryPercent === 'number') ||
    (set.signal && app.frame.wifiRssi !== undefined)
  // The signal and the battery side by side, as in the bar: at the foot of
  // the wide column, and beside the date under a tall one's time.
  const status = shown ? (
    <div className={`flex flex-row items-center ${wide ? `px-[${pad}px] pt-[${Math.round(u * 2)}px] pb-[${Math.max(Math.round(u * 2), inset)}px]` : `pb-[${Math.round(u * 0.5)}px]`} gap-[${Math.round(u * 2.2)}px]`}>
      {set.signal && app.frame.wifiRssi !== undefined ? (
        <div className={`flex pt-[${Math.round(u * 0.4) * 2}px]`}>
          <Signal rssi={app.frame.wifiRssi} u={u} color={INK} />
        </div>
      ) : null}
      {set.battery && typeof app.frame.batteryPercent === 'number' ? <Battery percent={app.frame.batteryPercent} charging={app.frame.batteryCharging} u={u} color={INK} /> : null}
    </div>
  ) : null
  // Beside the list a line's key goes over its words, a phrase a line in the
  // column's width ("press: go", "hold: talk"), close enough together that
  // the lock's phrase leaves the battery its room at the foot. Under it, a key
  // and its words a line, the keys' column as wide as the longest key needs.
  const helpSize = Math.round(u * (wide ? 3 : 2.9))
  const keyWidth = Math.round(Math.max(...help.map((line) => line.key.length)) * helpSize * 0.62)
  const helpBlock = help.length ? (
    <div className={`flex flex-col gap-[${Math.round(u * (wide ? 1 : 0.8))}px] px-[${pad}px] pt-[${Math.round(u * (wide ? 1.5 : 2))}px] pb-[${wide ? Math.round(u * 1.5) : Math.max(Math.round(u * 2), inset)}px] ${rule('t')} text-[${helpSize}px]`}>
      {help.map((line) => wide ? (
        <div className="flex flex-col min-w-0">
          <span className="font-bold whitespace-nowrap">{line.key}</span>
          {line.text.split(' · ').map((phrase) => (
            <span className={`min-w-0 text-[${GREY}] font-semibold leading-tight`}>{phrase}</span>
          ))}
        </div>
      ) : (
        <div className={`flex items-baseline gap-[${Math.round(u * 1.5)}px] min-w-0`}>
          <span className={`shrink-0 w-[${keyWidth}px] font-bold whitespace-nowrap`}>{line.key}</span>
          <span className={`flex-1 min-w-0 text-[${GREY}] font-semibold`}>{line.text}</span>
        </div>
      ))}
    </div>
  ) : null

  if (wide) {
    return (
      <div className={`flex flex-row w-full h-full min-w-0 min-h-0 bg-[${PAPER}] text-[${INK}]`}>
        <div className={`flex flex-col shrink-0 w-[${Math.round(u * 31)}px] h-full min-h-0 ${rule('r')}`}>
          <div className={`flex flex-col px-[${pad}px] pt-[${Math.max(Math.round(u * 2.5), inset)}px] pb-[${Math.round(u * 1.5)}px]`}>
            {heading}
          </div>
          {helpBlock}
          <div className="flex-1 min-h-0" />
          {status}
        </div>
        <div className="flex flex-col flex-1 min-w-0 min-h-0">
          <yield />
        </div>
      </div>
    )
  }
  // With nothing under the list its last row keeps out of the corners too.
  const foot = helpBlock ? 0 : inset
  return (
    <div className={`flex flex-col w-full h-full min-w-0 min-h-0 bg-[${PAPER}] text-[${INK}]`}>
      <div className={`flex items-end px-[${pad}px] pt-[${Math.max(Math.round(u * 3), inset) + hiddenTop(app.frame)}px] pb-[${Math.round(u * 1.5)}px] gap-[${Math.round(u * 2)}px]`}>
        {heading}
        {status}
      </div>
      <div className={`flex flex-col flex-1 min-h-0 ${rule('t')} pb-[${foot}px]`}>
        <yield />
      </div>
      {helpBlock}
    </div>
  )
}

// The bar along the top of a scene: the home screen's header made small, the
// time and the date (a tap: the scene list) on the left, the signal and the
// battery (a tap: the frame's page) on the right, for a finger: the keys'
// ring passes them by. One ink, a rule under it,
// none over the settings (`ruled` false), which hang from it. Under rounded
// corners its ends are padded by `ends` (docs/scene-guide.md "Rounded
// corners": a bar along the top, its background to the edges), and its words
// come down by `lift` from the top edge, where the corner cuts deepest.
function Strip({ app, u, set, now, ends, lift, ruled = true, home = false }) {
  const time = clock(now, set.clock)
  const date = set.date ? `${DAYS[now.getDay()].slice(0, 3)} ${now.getDate()} ${MONTHS[now.getMonth()].slice(0, 3)}` : null
  // The signal and the battery where the frame tells them (nothing on one that
  // cannot, and then no place to tap either).
  const signal = set.signal && app.frame.wifiRssi !== undefined
  const battery = set.battery && typeof app.frame.batteryPercent === 'number'
  const top = hiddenTop(app.frame) + lift
  return (
    <div className={`flex shrink-0 items-center h-[${Math.round(u * 6.5) + top}px] pt-[${top}px] px-[${Math.max(Math.round(u * 3), ends)}px] gap-[${Math.round(u * 2)}px] ${ruled ? rule('b') : ''} text-[${Math.round(u * 3.4)}px]`}>
      {/* Over the list itself (the square home) the time is no tap: the
          command that opens the list goes back from it. */}
      <div className={`flex flex-1 items-center min-w-0 h-full gap-[${Math.round(u * 1.6)}px]`} {...(home ? {} : tap('time', () => frameos.dispatch('sceneSwitcher')))}>
        {time ? <span className="font-bold whitespace-nowrap">{time}</span> : null}
        {date ? <span className="font-semibold truncate">{date}</span> : null}
      </div>
      {signal || battery ? (
        <div className={`flex items-center h-full gap-[${Math.round(u * 2.2)}px]`} {...tap('status', () => frameos.dispatch('sceneSettings', { page: 'frame' }))}>
          {/* The fan fills its box from the top: down to the middle of the battery and the words. */}
          {signal ? (
            <div className={`flex pt-[${Math.round(u * 0.4) * 2}px]`}>
              <Signal rssi={app.frame.wifiRssi} u={u} color={INK} />
            </div>
          ) : null}
          {battery ? <Battery percent={app.frame.batteryPercent} charging={app.frame.batteryCharging} u={u} color={INK} /> : null}
        </div>
      ) : null}
    </div>
  )
}

function Bar({ app, u, set, now, ends, lift, ruled = true }) {
  return (
    <div className={`flex flex-col w-full h-full bg-[${PAPER}] text-[${INK}]`}>
      <Strip app={app} u={u} set={set} now={now} ends={ends} lift={lift} ruled={ruled} />
      <div className="flex flex-col flex-1 min-h-0">
        <yield />
      </div>
    </div>
  )
}

export function get(app, context) {
  const frame = app.frame
  // The picture's own size, the way up it is held: frame.width is the panel's,
  // unturned, and an upright board (both are) was given the sideways home.
  const turned = turnOf(frame) % 180 !== 0
  const W = context.imageWidth ?? (turned ? frame.height : frame.width)
  const H = context.imageHeight ?? (turned ? frame.width : frame.height)
  const set = settingsOf(app.state)
  const paper = !!frame.paper
  const dark = set.colors === 'dark' || (set.colors === 'panel' && !paper)
  INK = dark ? '#ffffff' : '#000000'
  PAPER = dark ? '#000000' : '#ffffff'
  GREY = dark ? '#aaaaaa' : '#555555'
  RULE = paper ? INK : dark ? '#333333' : '#cccccc'
  THICK = paper
  // One unit, a hundredth of the shorter edge (the same look either way
  // round), times the "Text size"; on a glass narrower than 320 (a watch) no
  // less than 3.2 px, which keeps the smallest words at 9.
  const u = Math.max(Math.min(W, H) / 100, 3.2) * set.scale
  // The glass's rounded corners, where it has them (the Mosaico, a watch; 0 on
  // square glass and in a window): a bar pads its ends by 0.6 of the radius,
  // anything else at a corner sits 0.35 of it in from both edges.
  const corner = context.cornerRadius || 0
  const ends = Math.ceil(corner * 0.6)
  const inset = Math.ceil(corner * 0.35)
  const lift = Math.ceil(corner * 0.1)
  // The home screen's shape, the way up the picture is held: a quarter longer
  // one way than the other is wide or tall, else square.
  const shape = W >= H * 1.25 ? 'wide' : H >= W * 1.25 ? 'tall' : 'square'
  const now = new Date()
  // A clock to the minute: the header is due again when the minute turns. On
  // e-paper that never wakes the panel (the scene's own interval stays the
  // fastest it draws, scene_rhythm.nim): the time shown is when the picture
  // was drawn, brought up to date on the scene's next render.
  const clocked = () => {
    if (set.clock !== 'off' || set.date) frameos.setNextSleep(60 - now.getSeconds())
  }
  if (listShows(frame) && set.home) {
    clocked()
    return <Home app={app} u={u} set={set} now={now} shape={shape} inset={inset} ends={ends} lift={lift} small={Math.min(W, H) < 400} />
  }
  // "Nothing" is the whole glass, and so is a look this layout no longer has
  // (the rail beside the keys, before 2026.11.15).
  const barred = (app.state.look || 'bar') === 'bar'
  // The settings, pulled down from the top: they hang from the bar, no rule
  // between the two. Their keyboard up, they get the whole glass.
  if (settingsShow(frame) && barred && !frame.typing) {
    clocked()
    return <Bar app={app} u={u} set={set} now={now} ends={ends} lift={lift} ruled={false} />
  }
  // The scene list with no home screen gets the whole glass, and so does a
  // scene while its keyboard is up, and one that asks for it (a reader, its
  // "Full screen" setting: app.frame.fullScreen).
  if (frame.systemScene || frame.typing || frame.fullScreen) return <yield />
  if (!barred) return <yield />
  clocked()
  return <Bar app={app} u={u} set={set} now={now} ends={ends} lift={lift} />
}
