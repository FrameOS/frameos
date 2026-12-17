// A pocket reader's own layout (the reTerminal Sticky, the XTEINK X4 Pro: BOARDS
// below): a thin bar along the top of every scene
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
// White on black, or black on white (the "Colors" setting, put in place at
// the start of each render).
let INK = '#ffffff'
let GREY = '#aaaaaa'
let PAPER = '#000000'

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
    dark: state.colors !== 'light',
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
// The boards it is made for, each a pocket e-paper held upright (its 800x480
// panel turned 270): what their keys are called and where they point. `action`
// is the key a hand finds, the contract's `primary`: pressed, go; held, what
// the map says. The layout listens to it too: a press, where the map leaves
// the press to the scene, draws the picture again. `points` is where an arrow
// key points on the panel unturned (the preset's EMBEDDED_BOARD_KEYS), the one
// that is `prev` as the board is held first; `menu` is a Home key, where there
// is one, and `hidden` how many rows at the top to leave blank, held that way, for a
// case that covers the first of them. Another board is another entry, and its id in
// `settings.devices`.
const BOARDS = [
  // Seeed prints AI on the Action key, and AI stays its label in the event map.
  { action: 'AI', actionName: 'Action', points: { UP: [-1, 0], DOWN: [1, 0] } },
  // The XTEINK X4 Pro: the page keys on its long sides, the Home pad under the glass.
  { action: 'POWER', actionName: 'Power', points: { LEFT: [0, 1], RIGHT: [0, -1] }, menu: 'HOME', hidden: 4 },
]
// The board it runs on: the one whose keys the frame's event map names, else
// the Sticky (a map that names none, the preview).
function boardOf(map) {
  const labels = map.flatMap((rule) => (rule.match && rule.match.label ? String(rule.match.label).split('+') : []))
  return BOARDS.find((board) => labels.some((l) => l === board.action || l === board.menu || board.points[l])) || BOARDS[0]
}
const keyName = (board, label) => (label === board.action ? board.actionName : label[0] + label.slice(1).toLowerCase())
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
    case 'toggleScreen': return 'Screen'
    case 'toggleLight': return 'Light'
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
  // The Action key: pressed, the scene's (what is picked opens, and the
  // layout draws the picture again), unless the map binds it; held, the map's.
  const action = []
  const pressed = keyRule(map, board, board.action, 'press', rotate)
  action.push(`press: ${pressed ? actionSaid(pressed, set) : 'go'}`)
  const held = keyRule(map, board, board.action, 'longPress', rotate)
  if (held) action.push(`hold: ${actionSaid(held, set)}`)
  lines.push({ key: board.actionName, text: action.join(' · ') })
  // The arrows: here they move through the list, and held they move it a
  // page, whether the map makes the hold a scene back or on (the list takes a
  // scene direction as a screenful, scene.nim; in a scene that hold changes
  // the scene) or leaves it to the scene (the X4 Pro's page keys). Which way
  // is the arrow's, so it is not said, and each phrase fits the column beside
  // the list.
  const arrows = ['press: move']
  const [first, second] = Object.keys(board.points)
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
  // A Home key, where the board has one.
  const menu = []
  for (const [verb, gesture] of [['press', 'press'], ['hold', 'longPress']]) {
    const rule = board.menu && keyRule(map, board, board.menu, gesture, rotate)
    if (rule) menu.push(`${verb}: ${actionSaid(rule, set)}`)
  }
  if (menu.length) lines.push({ key: keyName(board, board.menu), text: menu.join(' · ') })
  // Two keys together, where the map makes them the Back key.
  const both = []
  const bothPressed = bothRule(map, 'press')
  if (bothPressed) both.push(`press: ${actionSaid(bothPressed, set)}`)
  const bothHeld = bothRule(map, 'longPress')
  if (bothHeld) both.push(`hold: ${actionSaid(bothHeld, set)}`)
  // The screen lock (docs/buttons.md): the pair the map makes it, held; the
  // same again unlocks. One phrase, as the column has room for. Pressed, that
  // pair is the light of a board that has one, and then a line of its own.
  const lock = map.find((rule) => rule.event === 'button' && rule.emit === 'screenLock' && rule.match &&
    rule.match.action === 'longPress' && String(rule.match.label || '').includes('+'))
  if (lock) {
    // In the keys' order down the side (the map names a pair in byte order: "DOWN+UP").
    const order = [board.action, first, second]
    const pair = String(lock.match.label).split('+').sort((a, b) => order.indexOf(a) - order.indexOf(b))
      .map((label) => keyName(board, label))
    const light = map.find((rule) => rule.event === 'button' && rule.emit === 'toggleLight' && rule.match &&
      rule.match.action === 'press' && rule.match.label === lock.match.label)
    if (light) lines.push({ key: pair.join('+'), text: 'press: light · hold: lock' })
    else both.push(`${pair.join('+')}: lock`)
  }
  if (both.length) lines.push({ key: 'Two keys', text: both.join(' · ') })
  return lines
}

// How to get around, read off the frame's event map, a line each: the Action key,
// the arrows, two keys together, the swipes. The home screen is where this is
// told: nothing on a scene says it (a rail of tabs beside the keys did, and
// was never used).
function helpLines(map, set, rotate) {
  const lines = map.some((rule) => rule.event === 'button') ? keyLines(map, set, rotate) : []
  const swipes = []
  if (swipeRule(map, 'bottom')) swipes.push('up: this list')
  if (swipeRule(map, 'top')) swipes.push('down: settings')
  if (swipeRule(map, 'left') || swipeRule(map, 'right')) swipes.push('sideways: back / forward')
  if (swipes.length) lines.push({ key: 'Swipe', text: swipes.join(' · ') })
  return lines
}

// The scene list, as a home screen: the time and the date over it, the
// battery and the signal, and under it how to get around. Held sideways
// (landscape, a Sticky at 0 or 180) all of that is a column on the left and the
// list has the whole height: stacked over and under it, they left the list a
// single row of tiles of the glass's 480 px (the UX bench, 2026-11-27). The
// column is narrow (31 units, 149 px), its help a phrase a line, so the list
// beside it is seven tiles across, one short of the whole glass's eight: at 49
// units the column was mostly empty and the list six across. In it the help
// comes right under the date, in letters as big as the column lets it have,
// and the battery and the signal at its foot (a band of nothing between the
// date and the help, the UX bench again).
function Home({ app, u, set, now, wide }) {
  const map = eventMap(app.frame)
  const time = clock(now, set.clock)
  // How to get around, unless the owner turned that help off; none while the
  // search has the keyboard up, which takes its room.
  const help = set.swipes && !app.frame.typing ? helpLines(map, set, turnOf(app.frame)) : []
  const pad = Math.round(u * (wide ? 2.5 : 4))
  const heading = (
    <div className="flex flex-col flex-1 min-w-0">
      {time ? <span className={`text-[${Math.round(u * (wide ? 8.5 : 13))}px] font-bold leading-none`}>{time}</span> : null}
      {set.date ? (
        <span className={`text-[${Math.round(u * (time ? (wide ? 3.3 : 3.6) : 6))}px] ${time ? `text-[${GREY}]` : ''} font-semibold ${wide ? '' : 'truncate'} pt-[${Math.round(u)}px]`}>
          {wide ? `${DAYS[now.getDay()]}, ${now.getDate()} ${MONTHS[now.getMonth()].slice(0, 3)}` : `${DAYS[now.getDay()]}, ${now.getDate()} ${MONTHS[now.getMonth()]}`}
        </span>
      ) : null}
      {!time && !set.date ? <span className={`text-[${Math.round(u * 6)}px] font-bold leading-none`}>Scenes</span> : null}
    </div>
  )
  const shown = (set.battery && typeof app.frame.batteryPercent === 'number') ||
    (set.signal && app.frame.wifiRssi !== undefined)
  const status = shown ? (
    <div className={`flex ${wide ? `flex-row items-center px-[${pad}px] py-[${Math.round(u * 2)}px]` : `flex-col items-end pb-[${Math.round(u * 0.5)}px]`} gap-[${Math.round(u * 1.5)}px]`}>
      {set.battery ? <Battery percent={app.frame.batteryPercent} charging={app.frame.batteryCharging} u={u} color={INK} /> : null}
      {set.signal ? <Signal rssi={app.frame.wifiRssi} u={u} color={INK} /> : null}
    </div>
  ) : null
  // Beside the list a line's key goes over its words, a phrase a line in the
  // column's width ("press: go", "hold: talk"), close enough together that
  // the lock's phrase leaves the battery its room at the foot.
  const helpBlock = help.length ? (
    <div className={`flex flex-col gap-[${Math.round(u * (wide ? 1 : 0.8))}px] px-[${pad}px] py-[${Math.round(u * (wide ? 1.5 : 2))}px] border-t-2 border-[${INK}] text-[${Math.round(u * (wide ? 3 : 2.9))}px]`}>
      {help.map((line) => wide ? (
        <div className="flex flex-col min-w-0">
          <span className="font-bold whitespace-nowrap">{line.key}</span>
          {line.text.split(' · ').map((phrase) => (
            <span className={`min-w-0 text-[${GREY}] font-semibold leading-tight`}>{phrase}</span>
          ))}
        </div>
      ) : (
        <div className={`flex items-baseline gap-[${Math.round(u * 1.5)}px] min-w-0`}>
          <span className={`shrink-0 w-[${Math.round(u * 16)}px] font-bold whitespace-nowrap`}>{line.key}</span>
          <span className={`flex-1 min-w-0 text-[${GREY}] font-semibold`}>{line.text}</span>
        </div>
      ))}
    </div>
  ) : null

  if (wide) {
    return (
      <div className={`flex flex-row w-full h-full min-w-0 min-h-0 bg-[${PAPER}] text-[${INK}]`}>
        <div className={`flex flex-col shrink-0 w-[${Math.round(u * 31)}px] h-full min-h-0 border-r-2 border-[${INK}]`}>
          <div className={`flex flex-col px-[${pad}px] pt-[${Math.round(u * 2.5)}px] pb-[${Math.round(u * 1.5)}px]`}>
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
  return (
    <div className={`flex flex-col w-full h-full min-w-0 min-h-0 bg-[${PAPER}] text-[${INK}]`}>
      <div className={`flex items-end px-[${pad}px] pt-[${Math.round(u * 3) + hiddenTop(app.frame)}px] pb-[${Math.round(u * 1.5)}px] gap-[${Math.round(u * 2)}px]`}>
        {heading}
        {status}
      </div>
      <div className={`flex flex-col flex-1 min-h-0 border-t-2 border-[${INK}]`}>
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
// none over the settings (`ruled` false), which hang from it.
function Bar({ app, u, set, now, ruled = true }) {
  const time = clock(now, set.clock)
  const date = set.date ? `${DAYS[now.getDay()].slice(0, 3)} ${now.getDate()} ${MONTHS[now.getMonth()].slice(0, 3)}` : null
  // The signal and the battery where the frame tells them (nothing on one that
  // cannot, and then no place to tap either).
  const signal = set.signal && app.frame.wifiRssi !== undefined
  const battery = set.battery && typeof app.frame.batteryPercent === 'number'
  const top = hiddenTop(app.frame)
  return (
    <div className={`flex flex-col w-full h-full bg-[${PAPER}] text-[${INK}]`}>
      <div className={`flex items-center h-[${Math.round(u * 6.5) + top}px] pt-[${top}px] px-[${Math.round(u * 3)}px] gap-[${Math.round(u * 2)}px] ${ruled ? `border-b-2 border-[${INK}]` : ''} text-[${Math.round(u * 3.4)}px]`}>
        <div className={`flex flex-1 items-center min-w-0 h-full gap-[${Math.round(u * 1.6)}px]`} {...tap('time', () => frameos.dispatch('sceneSwitcher'))}>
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
  INK = set.dark ? '#ffffff' : '#000000'
  PAPER = set.dark ? '#000000' : '#ffffff'
  GREY = set.dark ? '#aaaaaa' : '#555555'
  // One unit, a hundredth of the shorter edge (the same look either way
  // round), times the "Text size".
  const u = Math.min(W, H) / 100 * set.scale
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
    return <Home app={app} u={u} set={set} now={now} wide={W > H} />
  }
  // "Nothing" is the whole glass, and so is a look this layout no longer has
  // (the rail beside the keys, before 2026.11.15).
  const barred = (app.state.look || 'bar') === 'bar'
  // The settings, pulled down from the top: they hang from the bar, no rule
  // between the two. Their keyboard up, they get the whole glass.
  if (settingsShow(frame) && barred && !frame.typing) {
    clocked()
    return <Bar app={app} u={u} set={set} now={now} ruled={false} />
  }
  // The scene list with no home screen gets the whole glass, and so does a
  // scene while its keyboard is up, and one that asks for it (a reader, its
  // "Full screen" setting: app.frame.fullScreen).
  if (frame.systemScene || frame.typing || frame.fullScreen) return <yield />
  if (!barred) return <yield />
  clocked()
  return <Bar app={app} u={u} set={set} now={now} />
}
