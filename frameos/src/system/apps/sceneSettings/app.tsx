// The scene settings, `system/sceneSettings` (docs/scene-settings.md): the
// public fields of the scene it was opened from as a form to change and save,
// and behind its gear the frame's own page (Wi-Fi, display, layout, updates,
// who manages it, ...). A system app (docs/system-apps.md): an ordinary JSX app
// whose interpreter is in the system runtime, so it opens however much of the
// heap the scene before it used.
//
// The dispatcher (event_loop.nim) opens it with `sceneSettings` and hands it
// `state.from`, that scene's `fields` and their `values`, read before the
// switch (an ESP32 lets the scene go while this shows). Save is a
// `setCurrentScene` back to `from` with the values as its state; Cancel, the
// command again go back without them.
//
// The frame page is built here from facts: the host's through `frameos.frame`
// (read, apply, action: what any app with the "frame" permission has, and the
// link code and Unlink that are this page's alone) and the runtime's own
// through the same door (`page`, `layout`, `setLayout`, `keys`, `setKeys`,
// `name`, `state`, `app`: frameos/frame_page.nim, a system app's). Every word
// is here; no host has one.
//
// What it keeps is the scene's state (an interpreter may go between renders):
// the page and section showing, the edits, what was asked twice, the scene
// picked at the top of the scene's form.

const GEAR =
  'M20 9L21 3L27 3L28 9L32 11L36 7L41 12L37 16L39 20L45 21L45 27L39 28L37 32L41 36L36 41L32 37' +
  'L28 39L27 45L21 45L20 39L16 37L12 41L7 36L11 32L9 28L3 27L3 21L9 20L11 16L7 12L12 7L16 11Z' +
  'M17 24a7 7 0 1 0 14 0a7 7 0 1 0 -14 0Z'
// Two angle brackets (the code editor's button), a circle with an arrow, a
// minus and a plus, an eye and a chevron: 48 units square, as the gear is.
const CODE = 'M29.2 33.2 38.4 24 29.2 14.8 32 12l12 12-12 12zM18.8 33.2 9.6 24l9.2-9.2L16 12 4 24l12 12z'
const REFRESH = 'M24 8a16 16 0 1 0 16 16h-5a11 11 0 1 1-11-11v6l10-8.5L24 2Z'
const MINUS = 'M10 21h28v6H10z'
const PLUS = 'M21 10h6v11h11v6H27v11h-6V27H10v-6h11z'
const EYE = 'M2 24Q24 0 46 24Q24 48 2 24ZM7 24Q24 40 41 24Q24 8 7 24ZM24 17a7 7 0 1 1 0 14a7 7 0 1 1 0-14Z'
const CHEVRON = 'M15 9.5 18.5 6l18 18-18 18-3.5-3.5L29.5 24z'

// How long it waits for a touch or a key before it goes back unsaved: as long
// as an ESP32 that deep-sleeps stays up for it (fos_scenes.c BUILT_IN_SCENE_AWAKE_MS).
const UNWATCHED = 300 // how often it draws again by itself: it stays until somebody closes it
const ROUND_INSET = 12 // panel_shape.RoundInset: how far in from a round panel's rim it stays
const SETTINGS_ID = 'system/sceneSettings'
const CODE_EDITOR_ID = 'code-editor'
const CODE_EDITOR_NAME = 'Code editor'
// The frame page is a list of sections, a page each: their numbers in the
// state's `section` (-1 for the list) and their titles.
const SECTIONS = [
  'Wi-Fi', 'Bluetooth', 'Display', 'Layout', 'Sounds', 'Power', 'Date and time', 'Updates', 'Managed by',
  'Service keys', 'About',
]
const S_WIFI = 0
const S_BLUETOOTH = 1
const S_DISPLAY = 2
const S_LAYOUT = 3
const S_SOUNDS = 4
const S_POWER = 5
const S_CLOCK = 6
const S_UPDATES = 7
const S_PLANE = 8
const S_KEYS = 9
// The host's `updateState` (fos_ota_check_t), in words.
const UPDATE_CHECKING = 1
const UPDATE_AVAILABLE = 3
const UPDATE_INSTALLING = 5
const UPDATE_WORDS = ['', 'Checking…', 'Up to date', '', 'Could not check', 'Installing…']
const UPDATING = 'Updating…'
const OTHER = '\u0001' // a select box's `other` option; no value of its own is this
const HEADING = '\u0002' // a group's name in a select box's list: picks nothing
const OF_LAYOUT = '\u0003' // before the name of a layout's own field, on the Layout section
const NO_LAYOUT = 'none' // layout_choice.NoLayout: the choice that takes every layout away
// The types the panel cannot edit: what they hold is not text.
const UNEDITED = ['node', 'scene', 'image']
// The scales offered (frontend/src/utils/renderScale.ts RENDER_SCALE_STEPS).
const SCALES = ['0.25', '0.5', '0.75', '1', '1.25', '1.5', '2', '2.5', '3']
const PLANE_WORDS = 'Link it to manage it from FrameOS Cloud or from your own FrameOS backend.'
const WIFI_STATES = ['connected', 'hotspot', 'notFound', 'auth', 'connecting', 'unset']
const WIFI_BEFORE = ['Connected to ', 'Setup hotspot ', "Can't find ", 'Wrong password for ', 'Connecting to ']
const WIFI_AFTER = ['', '', '', '?', '…']
// The service keys the page offers: every field a control plane sends
// (apps.nim CloudServiceSettingsFields, which test_scene_settings.nim holds
// this to), by group, field and the words for it. A field named `url` is the
// one that is no secret.
const SERVICE_KEYS = [
  ['openAI', 'apiKey', 'OpenAI API key'], ['unsplash', 'accessKey', 'Unsplash access key'],
  ['homeAssistant', 'url', 'Home Assistant URL'], ['homeAssistant', 'accessToken', 'Home Assistant access token'],
  ['immich', 'url', 'Immich server URL'], ['immich', 'apiKey', 'Immich API key'],
  ['github', 'api_key', 'GitHub API key'], ['frameOS', 'apiKey', 'FrameOS Gallery API key'],
]
const KEYS_NOTE =
  'A key typed here stays on this frame and is used instead of the one its control plane ' +
  'sends. An address typed here is sent only keys typed here. Empty a field to remove its key.'
// The About card's rows (the host's `about`), in the order shown.
const ABOUT_ROWS = [
  ['chip', 'Chip'], ['board', 'Board'], ['system', 'System'], ['display', 'Display'], ['psram', 'PSRAM'],
  ['memory', 'Memory'], ['flash', 'Flash'], ['storage', 'Storage'], ['card', 'SD card'], ['uptime', 'Uptime'],
  ['mac', 'MAC address'], ['hostname', 'Host name'], ['frameId', 'Frame ID'], ['server', 'Server'], ['build', 'Build'],
]
const CHIPS = { aarch64: 'ARM 64-bit', arm64: 'ARM 64-bit', armv7l: 'ARMv7 32-bit', armv6l: 'ARMv6 32-bit', x86_64: 'x86-64', wasm: 'WebAssembly' }
// Tap and click sounds, by the names every wire uses.
const CLICK_SOUNDS = [['silent', 'Silent'], ['normal', 'Normal']]
// How long a tap keeps a deep-sleeping frame up, in seconds: the web app's
// Power choices, with the frame's own value added when it is none of them.
const AWAKE = [['0', 'Sleep as soon as it can'], ['60', '1 minute'], ['300', '5 minutes'], ['600', '10 minutes'], ['1800', '30 minutes']]
// What the Display page sets with a bar, live and with no Save, by the host's
// own names, each only where the host hands its percent over: the glass's
// brightness (never under 5 %), a frontlit e-paper's lamp and its warmth; and
// the Sounds page's, the frame's volume (docs/audio.md).
const BARS = [['brightness', 'Brightness '], ['frontlight', 'Light '], ['frontlightWarmth', 'Light color '], ['volume', 'Volume ']]
const VOLUME_BAR = 3
// Where each kind of sound goes, on a frame that lists its outputs: the field,
// its words, and the flag an output has while that kind goes to it.
const ROUTES = [['soundMedia', 'Media plays on', 'media'], ['soundFeedback', 'Signals sound on', 'feedback']]
// Which input hears what (the host's `soundInputs`), the same way.
const INPUT_ROUTES = [['soundRecord', 'Records with', 'record'], ['soundVoice', 'Voice chat hears with', 'voice']]
// The microphone's gain, in dB (sound.nim microphoneSettings: -12 to 24).
const GAINS = [-12, -6, 0, 6, 12, 18, 24]
// What to do, by plane (cloud, backend) and whether a QR code shows.
const LINK_HINTS = [
  'Open the page above and enter the code.',
  'Scan the QR code, or open the page above and enter the code.',
  'In your FrameOS backend, Adopt frame with the address and code above.',
  'In your FrameOS backend, Adopt frame with the address and code above, or paste what the QR code says.',
]
const UNLINK_WORDS =
  'The frame keeps its scenes and its Wi-Fi, and stops taking scenes, settings and ' +
  'commands from it. To manage it again, link it again from this page.'
// Why a cloud link stopped, by the host's word for it (`link.failed`).
const LINK_FAILED = ['reach', 'address', 'refused', 'lapsed', 'enroll']
const LINK_FAILED_WORDS = [
  'No FrameOS Cloud answered there. Check the address and try again.',
  'This address cannot be used. Change it below.',
  'It did not take the code. Try again.',
  'Nobody entered the code in time. Try again.',
  'The code was approved, but the frame could not join. Try again.',
]
// What the dispatcher hands over with the switch that opens it.
const HANDED = ['from', 'fields', 'values', 'opened', 'layout', 'noLayout', 'home', 'list']
// What a page keeps while it shows.
const KEPT = [
  'page', 'section', 'confirm', 'frameValues', 'edited', 'shown', 'unlinking', 'address', 'restarting', 'pageForm',
  'away', 'goneBack', 'wentBack', 'touchedAt', 'picked', 'stash',
]

// <waveforms> Generated by frameos/tools/generate_epaper_waveforms.py from docs/epaper-waveforms.json; do not edit.
// prettier-ignore
const WAVEFORMS = [
  ["stock", "Stock", "The panel's own waveforms, as its maker wrote them.", "", ""],
  ["fastwave", "Fastwave", "From Fastwave e-ink driver by Bootdsc (Apache-2.0): github.com/bootdsc/Fastwave-Eink-Driver. Black and white updates in about a tenth of a second, without the flash. After 10 refreshes a stock one clears the ghosts, once the panel has been quiet for a second. Experimental. Drives the panel outside what it is sold for: fast updates wear the glass, and ghosts or stains may not come clean.", "stock_every=10 stock_quiet_ms=1000 stock_late=20 fastwave_drive=0 fastwave_settle=1", "stock_every: stock refresh every, 2 to 1000 refreshes. stock_quiet_ms: quiet before the stock refresh, 0 to 60000 ms. stock_late: updates the stock refresh may wait, 0 to 1000 updates. fastwave_drive: drive frames, 0 to 20 frames. fastwave_settle: settle frames, 0 to 8 frames."],
  ["spectra6-fast", "Spectra 6 fast refresh", "From E-paper LUT research by Jonas Niesner (MIT and CC BY 4.0): github.com/jonasniesner/epaper-lut-research. A full color refresh about a quarter faster. Built at each refresh from the waveform the panel itself loaded, and checked first: when the panel cannot be read or its waveform is not one the recipe knows, the refresh is stock. Every 10th refresh is stock. Experimental. Tested by its authors on a few panels between 20 and 30 °C. A custom waveform can damage a panel for good.", "stock_every=10 stock_quiet_ms=0 stock_late=0 spectra_drop=4", "stock_every: stock refresh every, 2 to 1000 refreshes. stock_quiet_ms: quiet before the stock refresh, 0 to 60000 ms. stock_late: updates the stock refresh may wait, 0 to 1000 updates. spectra_drop: pairs dropped, 0 to 8 pairs."],
  ["pulse", "Pulse", "From SolarOS by nilseuropa (Apache-2.0): github.com/nilseuropa/solar_os. Black and white changes in short pulses of about 60 ms, each taking a pixel part of the way, so moving things show many times a second and settle a moment later. The panel counts as fast: scenes animate. A full refresh clears the ghosts when FrameOS counts enough of them. Outside the temperatures it was set for, partial updates are the panel's own. Experimental. A waveform tuned by its author on one reTerminal Sticky, not by the glass's maker, and not adjusted for temperature: it may leave ghosts or stains, and fast updates wear the glass.", "pulse_white=12 pulse_black=12 pulse_first=24 pulse_frames=4 pulse_rest=0 temp_min=10 temp_max=40 wear=1", "pulse_white: pulses to white, 1 to 31 pulses. pulse_black: pulses to black, 1 to 31 pulses. pulse_first: pulses after a full refresh, 1 to 31 pulses. pulse_frames: frames a pulse, 1 to 32 frames. pulse_rest: rest after a pulse, 0 to 4 frames. temp_min: coldest, 0 to 60 °C. temp_max: warmest, 0 to 60 °C. wear: wear before a full refresh, 1 to 8 changes a pixel."],
  ["grey-partial", "Grey partial", "From Grey partial refresh on the reTerminal Sticky by dmellok (AGPL-3.0): github.com/dmellok/sticky-grey-partial-demo. Partial updates that drive only the pixels that change, in one update of a fifth of a second or so, and leave every other pixel alone, greys included. On the Sticky's four grey panel they make greys too; in black and white they are a faster partial update than the panel's own. A full refresh clears the ghosts when FrameOS counts enough of them. Experimental. Tuned with a camera on one reTerminal Sticky between 18 and 32 °C, not by the glass's maker; outside that, partial updates are the panel's own. It may leave ghosts or stains, and fast updates wear the glass.", "temp_min=18 temp_max=32 vcom_offset=9 grey_black=12 grey_white=14 grey_whiten=7 grey_light=2 grey_dark=4 grey_quick=1 wear=3", "temp_min: coldest, 0 to 60 °C. temp_max: warmest, 0 to 60 °C. vcom_offset: vCOM below the measured, 0 to 20 steps of 0.05 V. grey_black: frames to black, 1 to 31 frames. grey_white: frames to white, 1 to 31 frames. grey_whiten: frames to lighten a grey, 1 to 15 frames. grey_light: light grey pulse, 1 to 15 frames. grey_dark: dark grey pulse, 1 to 15 frames. grey_quick: black and white while it moves, 0 to 1 (1 on, 0 off). wear: wear before a full refresh, 1 to 8 changes a pixel."],
]
const WAVEFORM_RISK = "At your own risk: an experimental waveform can wear or damage a panel for good, and FrameOS takes no liability for that."
// </waveforms>

const div = (a, b) => Math.trunc(a / b)
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi)
const px = (name, v) => ` ${name}-[${v}px]`
const at = (x, y, w, h) => `absolute${px('left', x)}${px('top', y)}${px('w', w)}${px('h', h)}`
const chordHalf = (radius, dy) => (Math.abs(dy) >= radius ? 0 : Math.floor(Math.sqrt(radius * radius - dy * dy)))
// Glass with its corners rounded off `r` round (context.cornerRadius,
// panel_shape.nim): how far in from both edges a box at a corner keeps clear,
// and how far in from a side a pill `h` tall, its top `top` from the glass's
// top or bottom, keeps its round end on the glass.
const cornerInset = (r) => Math.ceil(r * 0.35)
const pillClear = (r, top, h) => {
  const a = r - h / 2
  const b = r - top - h / 2
  return a <= 0 || b <= 0 ? 0 : Math.ceil(a - Math.sqrt(Math.max(a * a - b * b, 0)))
}
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const str = (v) => (typeof v === 'string' ? v : '')
const arr = (v) => (Array.isArray(v) ? v : [])
const int = (v, or) => (typeof v === 'number' ? Math.trunc(v) : or)
const lower = (v) => str(v).toLowerCase()

// --------------------------------------------------------------- the run
//
// One run is a render, an event or a handler of the page: the app whose state
// it reads, the host's facts as they are now and the runtime's own, each asked
// once a run.

let A = null
let facts // the host's (frameos.frame read): undefined until asked, null where it offers no page
let mine // the runtime's own (frameos.frame page)
let room = '' // the room the page was last laid out in, "width height": the keyboard's place on a round panel
let L = null // the look of the render under way

function enter(app) {
  A = app
  facts = undefined
  mine = undefined
}

// The frame's door. It throws where the page is not offered (turned off by the
// control plane while it showed): nothing is done then.
function host(op, arg) {
  try {
    return frameos.frame(op, arg)
  } catch (e) {
    return null
  }
}
const hostAction = (action) => host('action', action)
// What a layout around it calls this page.
const showName = (name) => host('name', name)

function info() {
  if (facts === undefined) {
    const read = host('read')
    facts = isObj(read) ? read : null
  }
  return facts
}

function own() {
  if (!mine) mine = host('page', room) || {}
  return mine
}

const S = () => A.state
const set = (key, value) => frameos.setState(key, value)
const obj = (key) => (isObj(S()[key]) ? S()[key] : {})
const onFrame = () => S().page === 'frame'
// The service keys: a page of the frame page's that is a form of its own.
const onKeys = () => S().page === 'keys'
// The frame page's section showing, -1 for its list.
const section = () => int(S().section, -1)
const opener = () => str(S().from)
// The scene the form is of: the one picked in its select, else the one it was
// opened over.
const formScene = () => str(S().picked) || opener()
// Opened straight on the frame page (`sceneSettings {page: "frame"}`): Back
// goes to the scene, not by way of its form.
// Opened straight on Layout (`{page: "layout"}`): leaving that page is leaving.
const openedOnLayout = () => S().opened === 'layout'
const openedOnFrame = () => S().opened === 'frame' || openedOnLayout()
// A scene's own settings on a desktop (event_loop.settingsWindows): its gear
// brings the frame page's window forward instead of turning its page.
const ownWindow = () => !!own().stay && own().id !== SETTINGS_ID
// The frame page's window on a desktop: the scenes' settings have their own.
const panelWindow = () => !!own().stay && own().id === SETTINGS_ID

// What the page's fields live in: the service keys' own, else the scene's.
const formOf = () => (onKeys() ? obj('pageForm') : S())
const fieldsOf = () => arr(formOf().fields)
const valuesOf = () => (isObj(formOf().values) ? formOf().values : {})
const editedOf = () => (isObj(formOf().edited) ? formOf().edited : {})
function formSet(key, value) {
  if (onKeys()) set('pageForm', { ...obj('pageForm'), [key]: value })
  else set(key, value)
}

// Somebody did something. Every touch moves the
// stamp, two in one millisecond included.
let lastTouch = 0
const touch = () => {
  lastTouch = Math.max(Date.now(), lastTouch + 0.001)
  set('touchedAt', lastTouch)
}

// The page under the keys and the pointer is another one: nothing typed in,
// scrolled or ringed on the last one is this one's. An element is known by its
// place in the tree, so the next render builds the page at another place
// (`slot`), where no field has the keyboard and the list is at its top.
const fresh = () => set('fresh', true)

// The scene's form or the frame page (on its list, or on `sect`). The host
// hears the frame page come up (a scan, on a frame that is not on Wi-Fi) and go
// away (no more redraws for its news), whichever of its sections shows.
function showPage(frame, sect = -1) {
  fresh()
  if (onFrame() && !frame) hostAction('close')
  set('page', frame ? 'frame' : 'scene')
  set('section', sect)
  set('confirm', -1)
  showName(frame ? 'Frame settings' : 'Scene settings')
  if (frame) hostAction('open')
}

// One of the frame page's sections, or its list (-1): nothing typed or shown
// there, nothing asked. What was edited and not saved on the section left is
// let go, as Back on any page does.
function openSection(sect) {
  fresh()
  for (const key of ['frameValues', 'confirm', 'unlinking', 'address', 'shown']) set(key, null)
  set('section', sect)
}

// ---------------------------------------------------------------- values

// A value as the text a field shows: a string as it is, anything else as JSON
// writes it.
function text(value) {
  if (value === null || value === undefined) return ''
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : JSON.stringify(value)
}

const isOn = (value) => (typeof value === 'boolean' ? value : ['true', '1', 'yes', 'on'].includes(text(value)))

// A value as the scene's state holds its field: a number for a number, a
// boolean for a switch, else the text (a json field's text the scene parses).
// Undefined when there is no value, or a number field holds no number: that
// one is not saved.
function saved(field, value) {
  if (value === undefined) return undefined
  const kind = str(field.type)
  const typed = text(value).trim()
  if (kind === 'boolean') return isOn(value)
  if (kind === 'integer') return /^[+-]?\d+$/.test(typed) ? Number(typed) : undefined
  if (kind === 'float') return /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(typed) ? Number(typed) : undefined
  return text(value)
}

// The values of `fields` as their owner keeps them (`saved`), by name.
function collect(fields, values) {
  const out = {}
  for (const field of fields) {
    if (!isObj(field)) continue
    const value = saved(field, values[str(field.name)])
    if (value !== undefined) out[str(field.name)] = value
  }
  return out
}

// A frame field's value: as changed on the page, else as the host has it.
function current(edits, read, name) {
  if (edits[name] !== undefined) return edits[name]
  if (name === 'wifiSsid') return read.wifi?.ssid
  if (name === 'cloudUrl') return read.link?.server
  if (name === 'bluetooth') return read.bluetooth?.on
  if (name === 'microphone') return typeof read.microphoneOff === 'boolean' ? !read.microphoneOff : undefined
  return read[name]
}

// -------------------------------------------------------- the frame page

// How the frame is doing on Wi-Fi, in words.
function wifiLine(wifi) {
  const i = WIFI_STATES.indexOf(str(wifi.state))
  if (i < 0) return 'Not connected'
  if (i === WIFI_BEFORE.length) return 'Not set up'
  return `${WIFI_BEFORE[i]}“${str(i === 1 ? wifi.hotspot : wifi.ssid)}”${WIFI_AFTER[i]}`
}

const field = (name, label, type) => ({ name, label, type })
const option = (value, label) => ({ value, label })
const options = (pairs) => pairs.map(([value, label]) => option(value, label))

const scaleLabel = (scale) => `${scale}×`
// A scale in quarters as the options spell it: 1, 1.25, 1.5, 2.
function scaleText(scale) {
  const quarters = Math.trunc(scale * 4 + 0.5)
  return `${div(quarters, 4)}${['', '.25', '.5', '.75'][quarters % 4]}`
}
const autoScale = () => scaleText(typeof own().autoScale === 'number' ? own().autoScale : 1)

// The frame page's entry of a waveform (WAVEFORMS: id, title, the note under
// the field, its options as it has them, what each is), the panel's own for
// one this build does not know.
const waveform = (id) => WAVEFORMS.find((w) => w[0] === id) || WAVEFORMS[0] || ['', '', '', '', '']
const experimental = (id) => !!WAVEFORMS.length && waveform(id) !== WAVEFORMS[0]

// The heading a layout is listed under: its category, else the store's shelf
// for its kind, so a layout without one joins those that name it (and one that
// still says what a shelf was called before 2026-11-19 goes under today's).
function layoutGroup(layout) {
  const category = str(layout.category).trim()
  if (!category) return layout.desktop ? 'Multi app layouts' : 'Single app layouts'
  if (lower(category) === 'desktop layouts') return 'Multi app layouts'
  if (lower(category) === 'full screen layouts') return 'Single app layouts'
  return category
}

const ordered = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
// The layouts on the frame in the page's order: by group, the groups by name,
// and in each the layouts by name, whatever the case. A host lists them as it
// holds them.
const layoutsInOrder = () =>
  arr(own().layouts)
    .slice()
    .sort(
      (a, b) =>
        ordered(lower(layoutGroup(a)), lower(layoutGroup(b))) || ordered(lower(a.name), lower(b.name)) || ordered(str(a.id), str(b.id))
    )

// What the Layout select holds: the frame's layout whatever has the focus, the
// one this page wears while it has it (from the frame's choice and the scene it
// was opened from), or none for one not on the frame.
function heldLayout() {
  const shown = str(own().held)
  return arr(own().layouts).some((layout) => layout.id === shown) ? shown : NO_LAYOUT
}

// The layout the Layout section shows: the one picked in its select and not
// saved yet, else the one it holds. "" for each scene's own.
function pickedLayout() {
  const picked = obj('frameValues').layout
  if (picked !== undefined) return str(picked)
  return own().layouts ? heldLayout() : NO_LAYOUT
}

// What the Layout row says: the layout the select holds, by name. "" on a
// frame with no layouts on it, which has no such row.
function layoutName() {
  const layouts = arr(own().layouts)
  if (!layouts.length) return ''
  const held = heldLayout()
  return str(layouts.find((layout) => layout.id === held)?.name) || 'No layout'
}

// The layout the frame shows its scenes in, grouped as the store shelves them
// under a heading each when there is more than one group; with it the settings
// of the layout picked, as they are on the one the frame wears or would be on
// another, named apart from the frame's own (a layout may call a field
// anything).
function layoutFields(fields, read) {
  const layouts = layoutsInOrder()
  if (!layouts.length) return
  const select = field('layout', 'Layout', 'string')
  select.options = []
  if (str(own().chosen)) select.options.push(option('', 'As each scene says'))
  select.options.push(option(NO_LAYOUT, 'No layout'))
  const grouped = lower(layoutGroup(layouts[0])) !== lower(layoutGroup(layouts[layouts.length - 1]))
  layouts.forEach((layout, i) => {
    const group = layoutGroup(layout)
    if (grouped && (i === 0 || lower(group) !== lower(layoutGroup(layouts[i - 1]))))
      select.options.push({ value: HEADING, label: group, heading: true })
    select.options.push(option(str(layout.id), str(layout.name)))
  })
  read.layout = heldLayout()
  fields.push(select)
  const id = pickedLayout()
  if (!id || id === NO_LAYOUT) return
  const held = host('layout', id)
  if (!held) return
  for (const f of arr(held.fields)) {
    if (!isObj(f) || UNEDITED.includes(str(f.type))) continue
    const value = isObj(held.values) ? held.values[str(f.name)] : undefined
    if (!str(f.label)) f.label = f.name
    f.name = OF_LAYOUT + str(f.name)
    if (value !== undefined) read[f.name] = value
    fields.push(f)
  }
}

// The fields of the frame page's section showing, in the shape of a scene's,
// from the host's facts. None on the list and on the sections that only say
// and do. While a plane is being connected, that page's own: the cloud's
// address, or none.
function frameFields(read) {
  const fields = []
  if (isObj(read.link)) {
    if (read.link.to === 'cloud') fields.push(field('cloudUrl', 'Cloud address', 'string'))
    return fields
  }
  const sect = section()
  const wifi = read.wifi
  if (sect === S_WIFI && isObj(wifi)) {
    // Those in range, the saved one first when it is not among them, and a
    // name to type.
    const held = str(wifi.ssid)
    const networks = arr(wifi.networks)
    const network = field('wifiSsid', 'Wi-Fi network', 'string')
    network.options = held && !networks.includes(held) ? [held] : []
    for (const name of networks) if (typeof name === 'string') network.options.push(name)
    network.select = true
    network.other = 'Other network…'
    network.otherPlaceholder = 'Network name'
    network.placeholder = 'Choose a network'
    network.scan = true
    fields.push(network)
    const password = field('wifiPassword', 'Password', 'string')
    password.secret = true
    password.placeholder = wifi.password === true ? 'Saved (type to change)' : 'Password'
    fields.push(password)
  }
  // The switch; the devices are the Bluetooth card's.
  if (sect === S_BLUETOOTH && read.bluetooth != null) fields.push(field('bluetooth', 'Bluetooth keyboards and mice', 'boolean'))
  if (sect === S_LAYOUT) layoutFields(fields, read)
  if (sect === S_DISPLAY) {
    const scale = field('renderScale', 'Scale', 'float')
    // One set elsewhere to a scale not offered (4) keeps its place in the list.
    const now = text(read.renderScale || 0)
    const steps = now === '0' || SCALES.includes(now) ? SCALES : [...SCALES, now]
    scale.options = [option('0', `Automatic (${scaleLabel(autoScale())})`), ...steps.map((step) => option(step, scaleLabel(step)))]
    fields.push(scale)
    const rotate = field('rotate', 'Rotation', 'integer')
    rotate.options = ['0', '90', '180', '270'].map((angle) => option(angle, `${angle}°`))
    fields.push(rotate)
    // Only a frame with an accelerometer: the host says so by handing the
    // setting over.
    if (read.autoRotate != null) fields.push(field('autoRotate', 'Auto-rotate', 'boolean'))
    const waves = arr(read.epaperWaveforms)
    if (waves.length > 1) {
      // Only a panel with an experimental waveform (docs/epaper-waveforms.md):
      // the host hands over the ids it has, the words are the table's.
      const wave = field('epaperWaveform', 'Waveform', 'string')
      wave.options = []
      for (const id of waves) if (waveform(id)[0] === id) wave.options.push(option(id, waveform(id)[1]))
      fields.push(wave)
      // Its options, text the driver reads: only with an experimental waveform
      // picked, the empty box showing that one's own.
      const picked = str(current(obj('frameValues'), read, 'epaperWaveform'))
      if (experimental(picked)) {
        const typed = field('epaperWaveformOptions', 'Waveform options', 'text')
        typed.placeholder = waveform(picked)[3]
        fields.push(typed)
      }
    }
  }
  // The frame's mute, under its volume's bar, where the host hands it over
  // (what plays now goes under it: frameList).
  if (sect === S_SOUNDS && typeof read.muted === 'boolean') fields.push(field('muted', 'Mute', 'boolean'))
  // Only a frame that makes them (a buzzer, a speaker, an LED that follows
  // them): the host says so by handing the mode over.
  if (sect === S_SOUNDS && read.clickSounds != null) {
    const sounds = field('clickSounds', 'Tap and click sounds', 'string')
    sounds.options = options(CLICK_SOUNDS)
    fields.push(sounds)
  }
  // Where media and signals go, on a frame with outputs to choose from (a
  // Pi's HDMI, its jack, a USB card, a HAT): the one going now as Automatic's
  // words, a chosen one not there now said so.
  if (sect === S_SOUNDS && typeof read.soundMedia === 'string') {
    const outputs = arr(read.soundOutputs).filter(isObj)
    for (const [name, label, flag] of ROUTES) {
      const route = field(name, label, 'string')
      const now = outputs.find((output) => output[flag] === true)
      route.options = [option('', now ? `Automatic (now ${str(now.name)})` : 'Automatic')]
      for (const output of outputs)
        route.options.push(option(str(output.id), `${str(output.name)}${output.present === true ? '' : ' (not connected)'}`))
      fields.push(route)
    }
  }
  // The microphone, where there is one or was (docs/audio.md "Inputs"), a
  // group of its own: its switch (on: it works; the host's `microphoneOff`
  // the other way round), its gain and which one hears what.
  if (sect === S_SOUNDS && typeof read.microphoneOff === 'boolean') {
    fields.push(field('microphone', 'Microphone', 'boolean'))
    if (typeof read.inputGain === 'number') {
      const gain = field('inputGain', 'Microphone gain', 'integer')
      gain.options = GAINS.map((db) => option(String(db), `${db > 0 ? '+' : ''}${db} dB`))
      fields.push(gain)
    }
    const inputs = arr(read.soundInputs).filter(isObj)
    for (const [name, label, flag] of INPUT_ROUTES) {
      if (typeof read[name] !== 'string' || inputs.length < 2) continue
      const route = field(name, label, 'string')
      const now = inputs.find((input) => input[flag] === true)
      route.options = [option('', now ? `Automatic (now ${str(now.name)})` : 'Automatic')]
      for (const input of inputs) route.options.push(option(str(input.id), `${str(input.name)}${input.present === true ? '' : ' (not connected)'}`))
      fields.push(route)
    }
  }
  // Only a frame that deep-sleeps: the host says so by handing it over.
  if (sect === S_POWER && read.awakeAfterInputSeconds != null) {
    const awake = field('awakeAfterInputSeconds', 'Stay awake after a press or tap', 'integer')
    const held = String(int(read.awakeAfterInputSeconds, 300))
    awake.options = options(AWAKE)
    if (!AWAKE.some(([value]) => value === held)) awake.options.push(option(held, `${held} seconds`))
    fields.push(awake)
  }
  // Only a panel the moon is drawn on.
  if (sect === S_POWER && read.sleepMark != null) fields.push(field('sleepMark', 'Sleep mark', 'boolean'))
  // An ESP32's clock, set by hand where no network time reaches it.
  if (sect === S_CLOCK && read.clock != null) {
    const clock = field('clock', 'Date and time', 'string')
    clock.placeholder = 'YYYY-MM-DD HH:MM'
    fields.push(clock)
  }
  return fields
}

// The scenes on the frame as its list has them.
const scenes = () => arr(A.frame.scenes)

// The name of a scene, the one it was opened over by default, from the host's
// scene list (its id without one).
function sceneName(id = opener()) {
  return str(scenes().find((scene) => scene.id === id && scene.name)?.name) || id
}

// Another scene picked at the top of the form: its fields in their place, with
// what it would start with (the frame's `layout`, which reads any scene's:
// types.layoutToWear), what was edited of the last one's let go. The scene it
// was opened over gets its own back as they were left, edits and all.
function pickScene(id) {
  if (id === formScene()) return
  if (!S().picked) set('stash', { fields: S().fields, values: S().values, edited: S().edited })
  const back = id === opener()
  const form = back ? obj('stash') : host('layout', id) || {}
  set('fields', arr(form.fields))
  set('values', isObj(form.values) ? form.values : {})
  set('edited', back && isObj(form.edited) ? form.edited : {})
  set('picked', back ? null : id)
  if (back) set('stash', null)
}

// The select at the top of the scene's form, to pick the scene whose settings
// it shows: the frame's scenes in their order, where there is more than one.
// None on a desktop, where a scene's settings are a window of their own.
function scenePicker() {
  if (own().stay) return null
  const options = scenes().map((scene) => option(str(scene.id), str(scene.name) || str(scene.id)))
  if (opener() && !options.some((o) => o.value === opener())) options.unshift(option(opener(), opener()))
  if (options.length < 2) return null
  const f = field('', 'Scene', 'string')
  f.options = options
  f.placeholder = 'Choose a scene'
  f.pick = pickScene
  return row(f, formScene(), false, false)
}

// The code editor's scene id where the frame holds it (docs/code-editor.md):
// the sample's id, else its name, as a plane may have given a copy another id.
function codeEditor() {
  let named = ''
  for (const scene of scenes()) {
    if (scene.id === CODE_EDITOR_ID) return CODE_EDITOR_ID
    if (!named && scene.name === CODE_EDITOR_NAME) named = str(scene.id)
  }
  return named
}

const builtIn = (id) => id === 'system/sceneSwitcher' || id === SETTINGS_ID || id.startsWith(`${SETTINGS_ID}#`)

// The scene the header's code button opens in the code editor: on the frame
// page's Layout the layout's shown there, on the scene's form the scene's it
// was opened from. "" for none: no editor, the rest of the frame page and the
// service keys (the frame's, no scene's), a built-in scene, or the editor
// itself (open on it already).
function codeOf(editor) {
  if (!editor || onKeys()) return ''
  const code = !onFrame() ? formScene() : section() === S_LAYOUT ? pickedLayout() : ''
  return code === editor || code === NO_LAYOUT || builtIn(code) ? '' : code
}

// Back to the scene it was opened from, nothing saved: the dispatcher knows
// which.
function leave() {
  set('wentBack', true)
  frameos.dispatch('sceneSettings', {})
}

// To `sceneId`, its public fields set to `state`, as a Save goes back. With
// `stay` on a desktop it does not go back: the focus goes to that scene's
// window and this one stays open beside it.
function goTo(sceneId, state, stay) {
  set('wentBack', !(stay && own().stay))
  frameos.dispatch('setCurrentScene', { sceneId, state })
}

// Back to the scene, its fields set to the values here. A scene's own settings
// window on a desktop stays instead, as an Apply would: the values go to the
// scene where it runs, in its window, and the window keeps the focus, its Save
// quiet until the next edit. Another scene picked in the form's select: to
// that one, with what was edited of its fields alone (the rest is what it
// starts with anyway, and a value it holds as it runs is newer than what the
// form read).
function save() {
  const id = formScene()
  if (!id) return leave()
  const edited = editedOf()
  const fields = id === opener() ? fieldsOf() : fieldsOf().filter((f) => isObj(f) && edited[str(f.name)])
  const values = collect(fields, valuesOf())
  if (ownWindow()) {
    host('state', JSON.stringify({ sceneId: id, state: values }))
    formSet('edited', {})
    return
  }
  goTo(id, values, false)
}

// The frame page's Save: what was edited there to the host, which applies what
// differs from what it has, or on Layout to the frame's own choice (the layout
// picked, for every scene, and what was changed of its settings: no host's).
// The page stays up so what it did shows, but Layout, done with once saved,
// goes back to the list.
function saveFrame(fields) {
  const changes = collect(fields, obj('frameValues'))
  if (changes.microphone !== undefined) {
    changes.microphoneOff = !changes.microphone
    delete changes.microphone
  }
  const layout = pickedLayout()
  set('frameValues', {})
  set('address', false)
  // A new rotation restarts the frame (the canvas is sized when it starts),
  // and so does a new waveform or new options for it (the panel's driver takes
  // them as the frame starts): the page says so until then.
  const before = info()
  const changed = (name) => changes[name] !== undefined && str(changes[name]) !== str(before[name])
  if (before && changes.rotate !== undefined && int(changes.rotate, -1) !== int(before.rotate, -1)) set('restarting', true)
  else if (before && (changed('epaperWaveform') || changed('epaperWaveformOptions'))) set('restarting', 'waveform')
  const onLayout = str(fields[0]?.name) === 'layout'
  const done = () => (openedOnLayout() ? leave() : openSection(-1))
  if (!Object.keys(changes).length) return onLayout ? done() : undefined
  fresh()
  if (!onLayout) return host('apply', changes)
  const names = []
  const edits = {}
  for (const f of fields) {
    const name = str(f.name)
    if (name[0] !== OF_LAYOUT) continue
    names.push(name.slice(1))
    if (changes[name] !== undefined) edits[name.slice(1)] = changes[name]
  }
  host('setLayout', JSON.stringify({ id: layout, names, changes: edits, choose: changes.layout !== undefined }))
  done()
}

// The service keys (docs/scene-settings.md "Service keys"): one field each,
// holding what was typed on the frame, a secret behind its eye. What a plane
// sent is said in the field's placeholder, a secret's never shown (the runtime
// says only that there is one).
function openKeysPage() {
  const held = host('keys') || {}
  const fields = []
  const values = {}
  for (const [group, name, label] of SERVICE_KEYS) {
    const f = field(label, label, 'string')
    const given = held.sent?.[group]?.[name]
    const secret = name !== 'url'
    if (secret) f.secret = true
    f.placeholder = !given ? 'Not set' : secret ? 'Saved (type to change)' : str(given)
    const typed = held.typed?.[group]?.[name]
    if (typed !== undefined) values[label] = typed
    fields.push(f)
  }
  set('pageForm', { fields, values })
  fresh()
  hostAction('close')
  set('page', 'keys')
  showName('Service keys')
}

// The keys edited here, kept by the host: an emptied one goes. The log says
// which, never a value.
function saveKeysPage() {
  const edited = editedOf()
  const values = valuesOf()
  const keys = []
  const names = []
  for (const [group, name, label] of SERVICE_KEYS) {
    if (edited[label] === undefined) continue
    keys.push([group, name, str(values[label]).trim()])
    names.push(label)
  }
  if (keys.length) host('setKeys', JSON.stringify({ keys, names: names.join(', ') }))
  showPage(true)
}

// What a bar of the Display page sets to the host, in percent: `live` while a
// finger drags it (set, not saved), else saved too.
function setBar(bar, pct, live) {
  const changes = { [BARS[bar][0]]: clamp(pct, bar === 0 ? 5 : 0, 100) }
  if (live) changes.live = true
  host('apply', changes)
}

function cancelLink() {
  set('address', false)
  hostAction('cancelLink')
  set('confirm', -1)
}

// Back, one step (its button, a Back key, the frame's back): from the service
// keys to the frame page's list, from asking to unlink or from connecting a
// plane (the link ends) to their section, from a section to the list, from the
// list to the scene's form, and from the form, or the list opened on its own,
// to the scene, nothing saved (true). The form reached from a list opened on
// its own (its "Current scene" row, a swipe down) goes back to that list.
function stepBack() {
  const read = info()
  const frame = onFrame() && !!read
  if (onKeys()) showPage(true)
  else if (frame && S().unlinking === true) set('unlinking', false)
  else if (frame && read.link != null) {
    set('frameValues', {})
    cancelLink()
  } else if (frame && section() >= 0 && !(openedOnLayout() && section() === S_LAYOUT)) openSection(-1)
  else if (frame && !openedOnFrame()) showPage(false)
  else if (!onFrame() && openedOnFrame() && read) showPage(true)
  else {
    leave()
    return true
  }
  return false
}

// One of the page's handlers. Run where the frame page was turned off while it
// showed, it only puts the scene's form back; any but one of the frame page's
// buttons (`button`) ends what was asked twice.
const handler = (run, button) => (e) => {
  enter(A)
  if (onFrame() && !info()) return showPage(false)
  if (!button) set('confirm', -1)
  run(e)
  touch()
}

// The values the fields of the page showing edit: the frame page's edits, else
// the form's own, which also remembers what was edited (Save lights).
function edit(frame, name, change) {
  if (frame) return set('frameValues', change(obj('frameValues')))
  formSet('values', change({ ...valuesOf() }))
  formSet('edited', { ...editedOf(), [name]: true })
}

const typedIn = (e) => str(e?.value ?? e?.target?.value)

// --------------------------------------------------------------- the picture

const grey = () => (L.paper ? '' : 'text-zinc-400')

function button(label, onClick, primary, extra) {
  let c = `${L.tight ? 'max-w-full' : 'shrink-0'} flex items-center rounded-full font-bold${px('h', div(L.line * 4, 5))}${px('px', L.inset)}`
  c += L.paper ? ' border-2 border-black' : primary ? ' bg-sky-600 active:bg-sky-500' : ' bg-zinc-800 active:bg-zinc-600'
  return (
    <div className={c + (extra || '')} look={primary ? 'primary' : 'button'} onClick={onClick}>
      {L.tight ? <span className="truncate">{label}</span> : label}
    </div>
  )
}

// The hole winds against the teeth: the default fill rule cuts it out.
function icon(path, side) {
  side = side || div(L.size * 6, 5)
  return (
    <svg viewBox="0 0 48 48" className={`shrink-0${px('w', side)}${px('h', side)}`}>
      <path d={path} fill="currentColor" />
    </svg>
  )
}

// A round button with a picture on it; `wide`, the header's: half as wide
// again as it is tall, its picture larger, easy to hit with a thumb.
function iconButton(lit, path, onClick, wide) {
  let c = `shrink-0 flex items-center justify-center rounded-full${px('h', div(L.line * 4, 5))}`
  c += px('w', wide ? div(L.line * 6, 5) : div(L.line * 4, 5))
  if (L.paper) c += lit ? ' bg-black text-white' : ' border-2 border-black'
  else c += lit ? ' bg-sky-600 active:bg-sky-500' : ' bg-zinc-800 active:bg-zinc-600'
  return (
    <div className={c} look={lit ? 'selected' : 'button'} onClick={onClick}>
      {icon(path, wide ? div(L.size * 3, 2) : 0)}
    </div>
  )
}

// The gear that opens the frame page, with its name beside it where the header
// has the room.
function gearButton(named, onClick) {
  if (!named) return iconButton(false, GEAR, onClick, true)
  let c = `shrink-0 flex items-center rounded-full font-bold${px('h', div(L.line * 4, 5))}${px('px', L.inset)}`
  c += px('gap', div(L.size, 2)) + (L.paper ? ' border-2 border-black' : ' bg-zinc-800 active:bg-zinc-600')
  return (
    <div className={c} look="button" onClick={onClick}>
      {icon(GEAR, div(L.size * 3, 2))}
      <span className="whitespace-nowrap">Frame settings</span>
    </div>
  )
}

const fieldBox = () =>
  `w-full rounded-lg${px('px', div(L.size * 2, 3))}` +
  (L.paper ? ' border-2 border-black' : ' bg-zinc-800 focus:bg-zinc-700 placeholder:text-zinc-500')

// A select box: its options, strings or {value, label}, in a list that opens
// over the panel, the one it holds lit, a group's name over its options
// (picks nothing), and its `other` last.
function selectBox(f, held, onChange) {
  const row = (value, label, picked) => (
    <option
      value={value}
      className={`rounded-lg${picked ? (L.paper ? ' bg-black text-white' : ' bg-sky-600') : L.paper ? '' : ' active:bg-zinc-600'}`}
      look={picked ? 'picked' : 'option'}
    >
      {label}
    </option>
  )
  const rows = arr(f.options).map((o) => {
    const value = isObj(o) ? text(o.value) : text(o)
    const label = isObj(o) ? str(o.label) : ''
    if (isObj(o) && o.heading === true)
      return (
        <option value={HEADING} className={`${L.paper ? 'font-bold' : 'text-zinc-400'}${px('text', div(L.size * 4, 5))}`} look="muted">
          {label}
        </option>
      )
    return row(value, label || value, value === held)
  })
  if (str(f.other)) rows.push(row(OTHER, f.other, held === OTHER))
  return (
    <select className={fieldBox() + px('h', L.line)} look="field" value={held} placeholder={str(f.placeholder)} onChange={onChange}>
      {rows}
    </select>
  )
}

// A box with a round button on its line (the networks' scan, a secret's eye).
const beside = (box, extra) => (
  <div className="flex items-center gap-2">
    <div className="flex-1 min-w-0">{box}</div>
    {extra}
  </div>
)

// One field: its label and what changes it, for the scene's form or (`frame`)
// the frame page, whose values are the host's until edited. `typing`: its
// select box's `other` option is picked, and its own value is typed under it.
// `shown`: a secret field's text in the clear (its eye, beside it, is lit).
function row(f, value, frame, typing, under) {
  const name = str(f.name)
  const kind = str(f.type)
  const label = str(f.label) || name
  if (kind === 'boolean') {
    // A switch, the label beside it: the whole row toggles, from what it shows.
    const lit = isOn(value)
    // (What is edited since, else what the row was drawn from: on the frame
    // page the host's, a layout's own settings among them.)
    const toggle = handler(() => {
      const now = (frame ? obj('frameValues') : valuesOf())[name]
      edit(frame, name, (values) => ({ ...values, [name]: !isOn(now !== undefined ? now : value) }))
    })
    let c = `shrink-0 flex rounded-full p-[3px]${px('w', div(L.line * 6, 5))}${px('h', div(L.line * 2, 3))}${lit ? ' justify-end' : ''}`
    c += L.paper ? ' border-2 border-black' : lit ? ' bg-sky-500' : ' bg-zinc-700'
    const knob = L.paper ? (lit ? ' bg-black' : ' border-2 border-black') : ' bg-white'
    return (
      <div className={`flex items-center justify-between${px('h', L.line)}`} onClick={toggle}>
        <span>{label}</span>
        <div className={c} look={lit ? 'switchOn' : 'switch'}>
          <div className={`h-full aspect-square rounded-full${knob}`} look={lit ? 'knobOn' : 'knob'} />
        </div>
      </div>
    )
  }
  const children = [
    <span className={`${L.paper ? '' : 'text-zinc-400'}${px('text', div(L.size * 4, 5))}`} look="muted">
      {label}
    </span>,
  ]
  if (f.select === true || arr(f.options).length > 0) {
    const pick = handler((e) => {
      const picked = typedIn(e)
      if (picked === HEADING) return
      // A select of the page's own (the scene the form is of): its own doing.
      if (f.pick) return f.pick(picked)
      const other = picked === OTHER
      // Another layout, whose settings show from now on: what was changed of
      // the last one's goes with them.
      const afresh = frame && name === 'layout' && picked !== pickedLayout()
      edit(frame, name, (values) => {
        const next = afresh ? {} : { ...values }
        next[name] = other ? '' : picked
        // Beside the values, on a field that has an `other`: the frame page's,
        // whose names it knows, never a scene's, which could be called anything.
        if (str(f.other)) next.typing = other
        return next
      })
    })
    const box = selectBox(f, typing ? OTHER : text(value), pick)
    // A button on the select box's line: scan for networks.
    children.push(f.scan === true ? beside(box, iconButton(false, REFRESH, press(() => hostAction('scan')))) : box)
  }
  if (children.length === 1 || typing) {
    // Text to type: a line, or lines for text and JSON.
    const lines = kind === 'text' || kind === 'json'
    const secret = f.secret === true
    const shown = S().shown === name
    const c = fieldBox() + (lines ? px('h', div(L.line * 5, 2)) + px('py', div(L.size, 3)) : px('h', L.line))
    const props = {
      className: c,
      look: 'field',
      value: text(value),
      placeholder: str(typing ? f.otherPlaceholder : f.placeholder),
      onChange: handler((e) => edit(frame, name, (values) => ({ ...values, [name]: typedIn(e) }))),
    }
    if (secret && !shown) props.type = 'password'
    else if (kind === 'integer' || kind === 'float') props.type = 'number'
    const box = lines ? <textarea {...props} /> : <input {...props} />
    // A password typed blind on a frame's keyboard is easy to get wrong: an eye
    // on its line shows it, and hides it again.
    const eye = handler(() => set('shown', S().shown === name ? '' : name))
    children.push(secret && !lines ? beside(box, iconButton(shown, EYE, eye)) : box)
  }
  // `under`: a line of the field's own (what the host would not take of it).
  if (under) children.push(under)
  return <div className={`flex flex-col${px('gap', div(L.gap, 3))}`}>{children}</div>
}

// A smaller grey line under what it is about; none for no text.
const note = (words) =>
  words ? (
    <div className={`${grey()}${px('text', div(L.size * 3, 4))}`} look="muted">
      {words}
    </div>
  ) : null

// The fields of the scene's form or the service keys, one under the other, or
// a line that says there are none; on the service keys what they do. The
// scene's form has the scene it is of at its top, to pick another.
function formList(padX, padY) {
  const values = valuesOf()
  const picker = onKeys() ? null : scenePicker()
  const rows = picker ? [picker] : []
  for (const f of fieldsOf()) if (isObj(f) && !UNEDITED.includes(str(f.type))) rows.push(row(f, values[str(f.name)], false, false))
  if (rows.length === (picker ? 1 : 0))
    rows.push(
      <div className={`text-center${L.paper ? '' : ' text-zinc-400'}`} look="muted">
        {formScene() ? 'This scene has no settings.' : 'No scene is showing.'}
      </div>
    )
  if (onKeys()) rows.push(note(KEYS_NOTE))
  return <div className={`flex flex-col${px('px', padX)}${px('py', padY)}${px('gap', L.gap)}`}>{rows}</div>
}

// One of the frame page's buttons does `run`.
const press = (run) =>
  handler(() => {
    run()
    set('confirm', -1)
  }, true)

// A button of the frame page. With `asks` (what it asks about) it asks twice:
// the first tap turns it into "Tap again" in red, the second does it.
function pressButton(label, run, asks) {
  const asking = asks !== undefined && S().confirm === asks
  const onClick =
    asks === undefined
      ? press(run)
      : handler(() => {
          const again = S().confirm === asks
          if (again) run()
          set('confirm', again ? -1 : asks)
        }, true)
  return button(asking ? 'Tap again' : label, onClick, false, asking ? (L.paper ? ' bg-black text-white' : ' bg-red-600 active:bg-red-500') : '')
}

// A control plane being connected (docs/scene-settings.md "Connecting the
// frame"): the same page for the cloud and a backend, a QR code of what the
// person has to share beside its code, where it goes and Cancel. The host
// draws neither code anywhere else and keeps no picture while one shows. The
// QR code is black on white, as a camera reads it best, on every panel, and
// left out where there is no room for one that scans. The cloud's `address`
// field (where it asked) when the link stopped, or when Change address beside
// its code asked for it; a link that stopped stays up saying why, with Try
// again.
function linkPage(link, width, height, address) {
  const backend = link.to === 'backend'
  const code = str(link.code)
  const failed = str(link.failed)
  // The words beside the QR code where the code and the longest button fit
  // there (11 letters' heights), else under it: a panel held upright, or a
  // large render scale on a small one.
  const inner = width - 2 * L.pad
  const least = L.size * 11
  const beside = Math.min(div(height * 45, 100), div(width * 2, 5))
  const under = inner - beside - L.gap < least
  // Under it the words and the buttons still show without scrolling.
  const side = under ? Math.min(Math.max(height - L.size * 20, 96), div(height * 2, 5), inner) : beside
  const qr = code && side >= 96 && str(link.qr) ? frameos.qr(link.qr) : null
  // A module a whole number of the panel's pixels, so its edges are sharp (a
  // dither on e-paper would grey them): the code in the middle of its box,
  // a whole pixel in from its corner.
  const scale = A.frame.scale || 1
  const sharp = qr ? div(Math.max(div(side * scale, qr.size + 4), 1) * (qr.size + 4), scale) : 0
  const words = [<div className="font-bold">{backend ? 'Your FrameOS backend' : 'FrameOS Cloud'}</div>]
  if (failed) {
    words.push(<div>{LINK_FAILED_WORDS[Math.max(LINK_FAILED.indexOf(failed), 0)]}</div>, note(str(link.detail)))
  } else if (!code) {
    // Asked for, and not answered yet; or approved, and enrolling.
    words.push(note('Waiting for FrameOS Cloud…'))
  } else {
    // The code as large as the page lets it be, in the panel's accent where it
    // shows colors (red is an ink of every color e-paper).
    const accent = L.color ? (L.paper ? ' text-red-600' : ' text-sky-400') : ''
    words.push(
      <div className={`font-bold${px('text', L.size * 2)}${accent}`}>{code}</div>,
      <div className={grey()} look="muted">
        {str(link.where)}
      </div>,
      note(LINK_HINTS[(backend ? 2 : 0) + (qr ? 1 : 0)])
    )
  }
  words.push(address)
  words.push(
    <div className="flex flex-wrap gap-2">
      {failed ? pressButton('Try again', linkTo('linkCloud')) : null}
      {pressButton('Cancel', linkTo('cancelLink'))}
      {code && !backend && !address ? pressButton('Change address', () => set('address', true)) : null}
    </div>
  )
  return (
    <div className={`flex ${under ? 'flex-col' : 'items-center'}${px('p', L.pad)}${px('gap', L.gap)}`}>
      {qr ? (
        <div className={`shrink-0 bg-white${px('w', side)}${px('h', side)}${px('pl', div(side - sharp, 2))}${px('pt', div(side - sharp, 2))}`}>
          <svg viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`} className={`shrink-0${px('w', sharp)}${px('h', sharp)}`}>
            <path d={qr.path} fill="#000" />
          </svg>
        </div>
      ) : null}
      <div className={`${under ? '' : 'flex-1 '}min-w-0 flex flex-col${px('gap', div(L.gap, 2))}`}>{words}</div>
    </div>
  )
}

// A link begun or ended, in the host's own words for it.
const linkTo = (action) => () => {
  set('address', false)
  hostAction(action)
}

const cardClass = () => `flex flex-col gap-1 p-3 rounded-lg${L.paper ? ' border-2 border-black' : ' bg-zinc-900'}`

// A card's row: the text beside its name where the two fit side by side, under
// it where they do not (a small or round panel), wrapped there rather than
// cut; none for no text.
const line = (label, words) =>
  words ? (
    <div className="flex flex-wrap gap-x-3">
      <span className={grey()} look="muted">
        {label}
      </span>
      <span className="ml-auto text-right">{words}</span>
    </div>
  ) : null

// 512 KB, 7.6 MB, 29 GB: a tenth under ten of a unit, in 1024s.
function bytes(n) {
  let unit = 0
  let base = 1
  // (No `<` before a `>=` on one line: the TypeScript reader takes the pair for type arguments.)
  while (base * 1024 <= n && unit < 4) {
    base *= 1024
    unit++
  }
  const tenths = Math.floor((n * 10 + Math.floor(base / 2)) / base)
  const count = unit > 0 && tenths < 100 ? `${div(tenths, 10)}${tenths % 10 ? `.${tenths % 10}` : ''}` : `${div(tenths + 5, 10)}`
  return `${count} ${unit > 0 ? 'KMGT'[unit - 1] : ''}B`
}

// One About row's words from the host's facts; none leaves the row out.
function aboutWords(about, key) {
  const value = about[key]
  if (key === 'chip') {
    // The processor: an ESP32's target ("esp32-s3"), a Linux kernel's machine
    // (uname) after its SoC where the device tree names one, its cores and its
    // clock.
    const parts = []
    if (str(about.soc)) parts.push(about.soc.toUpperCase())
    parts.push(CHIPS[str(value)] || str(value).toUpperCase())
    if (int(about.cores, 0) > 1) parts.push(`${int(about.cores, 0)} cores`)
    if (int(about.mhz, 0) > 0) parts.push(`${int(about.mhz, 0)} MHz`)
    return parts.join(' · ')
  }
  if (key === 'display') {
    // The panel's driver (a Linux frame's is its device) and its size.
    const parts = []
    const named = str(value) || str(own().device)
    if (named) parts.push(named)
    const panel = arr(own().panel)
    if (panel[0] > 0 && panel[1] > 0) parts.push(`${panel[0]}×${panel[1]}`)
    return parts.join(' · ')
  }
  if (typeof value === 'string') return value
  // What fills: [total, free].
  if (Array.isArray(value)) return value.length === 2 ? `${bytes(int(value[1], 0))} free of ${bytes(int(value[0], 0))}` : ''
  if (typeof value !== 'number') return ''
  if (key !== 'uptime') return bytes(Math.trunc(value))
  // 3 d 4:05, 0:05: days, then hours and minutes.
  const n = Math.trunc(value)
  return `${n >= 86400 ? `${div(n, 86400)} d ` : ''}${div(n % 86400, 3600)}${n % 3600 < 600 ? ':0' : ':'}${div(n % 3600, 60)}`
}

// A row of the frame page's list: the section it opens, how that stands now
// (cut short where it does not fit), and a chevron. The whole row is one
// button, a stop of the keys' ring.
function menuRow(label, summary, onClick) {
  let c = `flex items-center rounded-lg${px('h', L.line)}${px('px', div(L.inset * 2, 3))}${px('gap', div(L.size, 2))}`
  c += L.paper ? ' border-2 border-black' : ' bg-zinc-900 active:bg-zinc-700'
  return (
    <div className={c} look="button" onClick={onClick}>
      <span className={L.tight ? 'flex-1 truncate' : 'shrink-0'}>{label}</span>
      {L.tight ? null : (
        <span className={`flex-1 min-w-0 truncate text-right ${grey()}`} look="muted">
          {summary}
        </span>
      )}
      {icon(CHEVRON, L.size)}
    </div>
  )
}

// One of BARS: its name and its percent over a pill to drag (as tall as the
// buttons, to take a finger), a step down and a step up beside it (the keys
// reach those): set as it moves, no Save.
function barRow(index, pct) {
  const words = BARS[index][1] + (index === 1 && pct === 0 ? 'off' : `${pct}${index === 2 ? '% warm' : '%'}`)
  return slider(words, pct, (to, live) => setBar(index, to, live), () => int(info()[BARS[index][0]], 100))
}

// A bar to drag: `setTo(percent, live)` as it moves (live) and when it lifts,
// `nowOf()` what the host has for a step.
function slider(words, pct, setTo, nowOf) {
  // Set as the finger moves, so the glass shows it; saved when it lifts.
  const drag = handler((e) => setTo(Math.trunc((e.width > 0 ? e.localX / e.width : 0) * 20 + 0.5) * 5, e.type !== 'pointerUp'))
  // 10 % steps, 5 from 10 % down, saved at each.
  const step = (up) =>
    press(() => {
      const now = nowOf()
      const by = now + up <= 10 ? 5 : 10
      setTo(div(up ? now + by : now - 1, by) * by, false)
    })
  // The fill is a pill of its own, a little inside: overflow-hidden clips to a
  // rectangle, and its square corners stood out of the round end.
  return (
    <div className={`flex flex-col${px('gap', div(L.gap, 3))}`}>
      <span className={`${grey()}${px('text', div(L.size * 4, 5))}`} look="muted">
        {words}
      </span>
      <div className="flex items-center gap-2">
        {iconButton(false, MINUS, step(0))}
        <div
          className={`flex-1 rounded-full p-[3px]${px('h', div(L.line * 4, 5))}${L.paper ? ' border-2 border-black' : ' bg-zinc-800'}`}
          look="field"
          onPointerDown={drag}
          onPointerMove={drag}
          onPointerUp={drag}
        >
          <div className={`h-full rounded-full ${L.paper ? 'bg-black' : 'bg-sky-600'} w-[${pct}%]`} />
        </div>
        {iconButton(false, PLUS, step(1))}
      </div>
    </div>
  )
}

// The frame's sources of sound (docs/audio.md "The mixer"; the host's
// `soundSources`): each by its name, what it plays, its own bar and mute, and
// Stop for one that plays on in the background, with when it stops by itself.
// A recording is listed with no bar: the microphone's switch ends it.
// A source by its scene's name, and its key only where that scene plays more
// than one (`sources`, all of them).
function sourceName(source, sources) {
  if (source.kind === 'feedback') return 'Taps, keys and tones'
  const scene = scenes().find((s) => str(s.id) === str(source.scene))
  const named = (scene && str(scene.name)) || str(source.scene) || str(source.source)
  const several = sources.filter((s) => str(s.scene) === str(source.scene)).length > 1
  return several && str(source.key) ? `${named}: ${str(source.key)}` : named
}

const clock = (ms) => {
  const at = new Date(ms)
  return `${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}`
}

// The sources one hears: neither the frame's own signals nor a recording.
const heard = (read) => arr(read.soundSources).filter((source) => isObj(source) && source.kind !== 'feedback' && source.kind !== 'record')

function sourcesCard(sources) {
  const rows = [<span className="font-bold">Playing now</span>]
  for (const source of sources) {
    const key = str(source.source)
    const quiet = source.muted === true
    const pct = clamp(int(source.volume, 100), 0, 100)
    const level = (to, live, mute) => host('apply', { sourceLevel: { source: key, volume: clamp(to, 0, 100), muted: mute, live } })
    // A radio's song as it changes, else a file's artist and title, else its name.
    const meta = source.meta && typeof source.meta === 'object' ? source.meta : {}
    const tagged = [str(meta.artist), str(meta.title)].filter((part) => part).join(' - ')
    let about = source.kind === 'record' ? 'Recording' : str(meta.stream) || tagged || str(source.label)
    if (source.state === 'paused' && source.kind !== 'feedback') about = about ? `${about}, paused` : 'Paused'
    const stops = typeof source.stopAt === 'number' && source.stopAt > 0 ? `Stops at ${clock(source.stopAt)}` : ''
    rows.push(
      <div className="flex items-center gap-3">
        <div className="grow min-w-0 flex flex-col">
          <span className="truncate">{sourceName(source, sources)}</span>
          {about ? (
            <span className={`truncate ${grey()}`} look="muted">
              {about}
            </span>
          ) : null}
          {stops ? (
            <span className={grey()} look="muted">
              {stops}
            </span>
          ) : null}
        </div>
        {source.kind === 'record' ? null : pressButton(quiet ? 'Unmute' : 'Mute', () => level(pct, false, !quiet))}
        {source.background === true ? pressButton('Stop', () => host('apply', { stopSource: key })) : null}
      </div>
    )
    if (source.kind !== 'record')
      rows.push(
        slider(`Volume ${quiet ? 'muted' : `${pct}%`}`, pct, (to, live) => level(to, live, quiet), () => {
          const now = arr(info()?.soundSources).find((s) => isObj(s) && s.source === key)
          return int(now?.volume, 100)
        })
      )
  }
  return (
    <div className={cardClass()} look="card">
      {rows}
    </div>
  )
}

// A keyboard or mouse on the Bluetooth card: its name, else its address, over
// what it is (`unknown` when it says neither) and `state`, and its button.
function bluetoothRow(device, unknown, state, extra) {
  const what = device.keyboard === true && device.mouse === true ? 'Keyboard and mouse' : device.keyboard === true ? 'Keyboard' : device.mouse === true ? 'Mouse' : unknown
  return (
    <div className="flex items-center gap-3">
      <div className="grow min-w-0 flex flex-col">
        <span className="truncate">{str(device.name) || str(device.address)}</span>
        <span className={grey()} look="muted">
          {what + state}
        </span>
      </div>
      {extra}
    </div>
  )
}

const muted = (words) => (
  <span className={grey()} look="muted">
    {words}
  </span>
)

// The keyboards and mice the frame knows (the host's `bluetooth`): each by its
// name, else its address, what it is and whether it is connected, with Forget
// (asked twice); then Pair, or Stop while the frame looks and the new ones it
// hears (`found`), each with its own Pair: nothing new connects until it is
// picked.
function bluetoothCard(bluetooth) {
  const devices = arr(bluetooth.devices)
  const rows = [<span className="font-bold">Bluetooth</span>]
  if (!devices.length) rows.push(muted('No keyboard or mouse paired yet.'))
  for (const device of devices) {
    const forget = `btForget ${str(device.address)}`
    rows.push(
      bluetoothRow(device, 'Device', device.connected === true ? ', connected' : ', not connected', pressButton('Forget', () => hostAction(forget), forget))
    )
  }
  if (bluetooth.pairing === true) {
    rows.push(
      <div className="flex items-center gap-3">
        <span className="grow min-w-0">Looking for keyboards and mice: put yours in pairing mode, then pick it.</span>
        {pressButton('Stop', () => hostAction('btStop'))}
      </div>
    )
    for (const device of arr(bluetooth.found))
      rows.push(
        bluetoothRow(
          device,
          'Keyboard or mouse',
          '',
          device.connecting === true ? muted('Pairing…') : pressButton('Pair', () => hostAction(`btConnect ${str(device.address)}`))
        )
      )
  } else if (bluetooth.ready !== true) rows.push(muted('Starting…'))
  else rows.push(<div className="flex">{pressButton('Pair a keyboard or mouse', () => hostAction('btPair'))}</div>)
  return (
    <div className={cardClass()} look="card">
      {rows}
    </div>
  )
}

// How the keyboards and mice stand, for the list: off, or how many are
// connected of those paired.
function bluetoothLine(bluetooth) {
  if (bluetooth.on !== true) return 'Off'
  const devices = arr(bluetooth.devices)
  const connected = devices.filter((device) => device.connected === true).length
  return !devices.length ? 'On' : !connected ? 'Not connected' : `${connected} connected`
}

// "1 update", "2 updates".
const counted = (n, noun) => `${n}${noun}${n !== 1 ? 's' : ''}`

// The store scenes on the frame with a newer version, as the scene store's host
// has them from the control plane (docs/scene-store.md "What has updates"): how
// many, how many the frame may take itself, and whether it takes them now.
// `listed` is -1 where nothing is known (no plane, no host).
function sceneUpdates() {
  let store = null
  try {
    store = frameos.store()
  } catch (e) {}
  const found = { listed: -1, movable: 0, busy: false }
  if (!isObj(store)) return found
  found.busy = store.busy === 'updateAll'
  if (Array.isArray(store.updates)) {
    found.listed = store.updates.length
    found.movable = store.updates.filter((update) => !(isObj(update) && update.owner === true)).length
  }
  return found
}

// The frame page: its sections in a list, a row each that says how that stands
// and opens its page, under the buttons that act on the frame; or a section's
// page: what it says (a card of label and text rows), what it does (its
// buttons) and what can be changed there (`fields`, the same rows as a
// scene's); or, while a control plane is being connected, that.
function frameList(read, fields, width, height) {
  const actions = arr(read.actions)
  const offers = (action) => actions.includes(action)
  const edits = obj('frameValues')
  if (isObj(read.link)) {
    // The link's own field (the cloud's address, saved with Save), and what the
    // host would not take of it. Not while it waits for its first answer: that
    // is a moment, too short to type in.
    const address =
      fields.length > 0 && (str(read.link.failed) || S().address === true)
        ? row(fields[0], current(edits, read, 'cloudUrl'), true, false, note(str(read.note)))
        : null
    return linkPage(read.link, width, height, address)
  }
  const list = (children) => <div className={`flex flex-col${px('p', L.pad)}${px('gap', L.gap)}`}>{children}</div>
  if (S().unlinking === true && offers('unlink')) {
    // Leaving the plane that manages the frame (the host's `unlink`): asked
    // here, and again on the button ("Tap again"), as nothing at the frame
    // links it back but a new code.
    const unlink = () => {
      set('unlinking', false)
      hostAction('unlink')
    }
    return list([
      <div className="font-bold">{`Unlink from ${str(read.managedBy)}?`}</div>,
      <div>{UNLINK_WORDS}</div>,
      <div className="flex gap-2">
        {pressButton('Unlink', unlink, 'unlink')}
        {pressButton('Cancel', () => set('unlinking', false))}
      </div>,
    ])
  }
  const sect = section()
  const wifi = read.wifi
  const about = read.about
  const version = str(read.version)
  const update = int(read.updateState, -1)
  // Who manages it: nobody, where the host offers a plane to link to (each
  // button opening the same page: linkPage).
  const cloud = offers('linkCloud')
  const backend = offers('adopt')
  const managedBy = cloud || backend ? 'Nobody' : str(read.managedBy)
  const percent = read.battery?.percent
  const charge = typeof percent === 'number' ? `${Math.trunc(percent)}%` : ''
  const release = update === UPDATE_AVAILABLE ? `${str(read.updateVersion)} available` : update >= 0 ? str(UPDATE_WORDS[update]) : ''
  // The store scenes with a newer version, where the control plane says: read
  // where they are shown.
  const updates = sect < 0 || sect === S_UPDATES ? sceneUpdates() : { listed: -1, movable: 0, busy: false }
  // How it stands, at the top of every page: what the last Save could not do,
  // a restart on its way, and what the section says.
  const card = [line('Not saved', str(read.note))]
  if (S().restarting === true) card.push(line('Rotation', 'Restarting to turn the screen'))
  else if (S().restarting === 'waveform') card.push(line('Waveform', 'Restarting to change the waveform'))
  const buttons = []
  if (sect < 0) {
    // What acts on the frame, at the top of the list.
    buttons.push(pressButton('Render again', () => hostAction('render')))
    if (offers('restart')) buttons.push(pressButton('Restart FrameOS', () => hostAction('restart'), 'restart'))
    // An app cannot reboot the device it runs on.
    if (own().app) buttons.push(pressButton('App settings', () => host('app')))
    else buttons.push(pressButton('Reboot', () => hostAction('reboot'), 'reboot'))
  } else if (sect === S_WIFI && isObj(wifi)) {
    card.push(line('Wi-Fi', wifiLine(wifi)))
    if (wifi.state === 'connected') {
      if (typeof wifi.rssi === 'number') card.push(line('Signal', `${Math.trunc(wifi.rssi)} dBm`))
      card.push(line('Address', str(wifi.ip)))
    }
  } else if (sect === S_POWER) card.push(line('Battery', charge))
  else if (sect === S_UPDATES) {
    card.push(line('Version', version), line('Update', release))
    if (update === UPDATE_AVAILABLE) buttons.push(pressButton('Install update', () => hostAction('installUpdate'), 'installUpdate'))
    else if (update >= 0 && update !== UPDATE_CHECKING && update !== UPDATE_INSTALLING)
      buttons.push(pressButton('Check for updates', () => hostAction('checkUpdate')))
    card.push(
      line('Scenes', updates.busy ? UPDATING : updates.listed > 0 ? counted(updates.listed, ' update') : updates.listed === 0 ? UPDATE_WORDS[2] : '')
    )
    if (updates.movable > 0 && !updates.busy)
      buttons.push(pressButton('Update scenes', () => frameos.storeAction('updateAll', {}), 'updateAll'))
  } else if (sect === S_PLANE) {
    card.push(line('Managed by', managedBy))
    if (cloud || backend) card.push(note(PLANE_WORDS))
    if (cloud) buttons.push(pressButton('Link to cloud', linkTo('linkCloud')))
    if (backend) buttons.push(pressButton('Link to backend', linkTo('adopt')))
    if (offers('unlink')) buttons.push(pressButton('Unlink', () => set('unlinking', true)))
  } else if (sect > S_KEYS) {
    // What the frame is: looked up, not changed.
    card.push(line('Version', version))
    if (isObj(about)) for (const [key, label] of ABOUT_ROWS) card.push(line(label, aboutWords(about, key)))
  }
  const page = []
  if (card.some((child) => child))
    page.push(
      <div className={cardClass()} look="card">
        {card}
      </div>
    )
  if (buttons.length) page.push(<div className={`flex flex-wrap${px('gap', div(L.gap, 2))}`}>{buttons}</div>)
  if (sect < 0) {
    // The sections, each where the host has what it holds, saying how it
    // stands: closer to each other than to the buttons, one list.
    const rows = []
    // The scene it was opened over, the list's first row: its settings (the
    // form, or on a desktop their window), which a swipe down reaches here.
    if (opener() && !builtIn(opener()))
      rows.push(
        menuRow(
          'Current scene',
          sceneName(),
          press(() => {
            // On a desktop the scene's settings are a window of their own: it
            // comes forward beside this one. Else back there is this list,
            // however the panel was opened.
            if (panelWindow()) return frameos.dispatch('sceneSettings', { page: 'scene' })
            set('opened', 'frame')
            showPage(false)
          })
        )
      )
    SECTIONS.forEach((title, i) => {
      let s = ''
      let shown = true
      if (i === S_WIFI) {
        shown = isObj(wifi)
        if (shown) s = wifiLine(wifi)
      } else if (i === S_BLUETOOTH) {
        shown = isObj(read.bluetooth)
        if (shown) s = bluetoothLine(read.bluetooth)
      } else if (i === S_DISPLAY) {
        const scale = typeof read.renderScale === 'number' ? read.renderScale : 0
        s = `${read.autoRotate === true ? 'Auto-rotate' : `${int(read.rotate, 0)}°`} · `
        s += scale > 0 ? scaleLabel(scaleText(scale)) : `Automatic (${scaleLabel(autoScale())})`
        if (experimental(str(read.epaperWaveform))) s += ` · ${waveform(read.epaperWaveform)[1]}`
      } else if (i === S_LAYOUT) {
        s = layoutName()
        shown = !!s
      } else if (i === S_SOUNDS) {
        const clicks = str(read.clickSounds)
        const words = []
        if (typeof read.volume === 'number') words.push(read.muted === true ? 'Muted' : `${Math.trunc(read.volume)}%`)
        // A host with no volume of its own (the browser's preview) says what plays.
        else if (heard(read).length) words.push(`${heard(read).length} playing`)
        if (clicks) words.push(CLICK_SOUNDS.find(([value]) => value === clicks)?.[1] ?? clicks)
        if (arr(read.soundSources).some((source) => isObj(source) && source.kind === 'record')) words.push('Recording')
        else if (read.microphoneOff === true) words.push('Microphone off')
        s = words.join(' · ')
        shown = !!s
      } else if (i === S_POWER) {
        const awake = read.awakeAfterInputSeconds
        const held = String(int(awake, 300))
        s = charge || (awake == null ? '' : (AWAKE.find(([value]) => value === held)?.[1] ?? `${held} seconds`))
        shown = !!s
      } else if (i === S_CLOCK) {
        s = str(read.clock)
        shown = !!s
      } else if (i === S_UPDATES) {
        shown = update >= 0 || updates.listed >= 0
        s =
          update === UPDATE_AVAILABLE ? release
          : updates.busy ? UPDATING
          : updates.listed > 0 ? counted(updates.listed, ' scene update')
          : update > 0 ? release
          : update < 0 ? UPDATE_WORDS[2]
          : version
      } else if (i === S_PLANE) {
        s = managedBy
        shown = !!s || offers('unlink')
      } else if (i === S_KEYS) {
        // Where the host keeps keys typed on the frame.
        shown = !!own().keys
      } else {
        s = version
        shown = !!s || isObj(about)
      }
      if (shown) rows.push(menuRow(title, s, press(() => (i === S_KEYS ? openKeysPage() : openSection(i)))))
    })
    page.push(<div className={`flex flex-col${px('gap', div(L.gap, 3))}`}>{rows}</div>)
    return list(page)
  }
  // The glass's brightness and its light, where the host can set them: live, no
  // Save, and first, where no list has to scroll to them.
  if (sect === S_DISPLAY)
    BARS.forEach(([name], index) => index !== VOLUME_BAR && typeof read[name] === 'number' && page.push(barRow(index, Math.trunc(read[name]))))
  // The volume, the same way: heard as it moves, one note at it when it lifts.
  if (sect === S_SOUNDS && typeof read.volume === 'number') page.push(barRow(VOLUME_BAR, Math.trunc(read.volume)))
  const typing = edits.typing === true
  // What sounds now, each at its own level, right under the frame's Mute (what
  // the page is opened for), shown once anything but the frame's own signals
  // plays.
  const sources = arr(read.soundSources).filter(isObj)
  let playing = sect === S_SOUNDS && sources.some((source) => source.kind !== 'feedback') ? sourcesCard(sources) : null
  for (const f of fields) {
    const name = str(f.name)
    page.push(row(f, current(edits, read, name), true, typing && name === 'wifiSsid'))
    if (name === 'muted' && playing) {
      page.push(playing)
      playing = null
    }
    if (name === 'microphone') page.push(note('When it is off, nothing on the frame listens: no recording and no voice chat.'))
    const picked = name === 'epaperWaveform' || name === 'epaperWaveformOptions' ? str(current(edits, read, 'epaperWaveform')) : ''
    // At the owner's own risk, said where it is picked and before anything else
    // about it: right under the choice, where no scroll hides it. Bold, and red
    // where the panel has it.
    if (name === 'epaperWaveform' && experimental(picked))
      page.push(<div className={`font-bold${L.paper ? (L.color ? ' text-red-600' : '') : ' text-red-400'}`}>{WAVEFORM_RISK}</div>)
    // A turned LCD copies every frame to its place: there is no drawing it
    // turned.
    if (name === 'rotate')
      page.push(
        note(
          L.paper
            ? 'A new rotation restarts the frame.'
            : 'A new rotation restarts the frame. Any rotation but 0° adds a noticeable delay to every frame of an animated scene.'
        )
      )
    else if (name === 'autoRotate')
      page.push(note('The picture turns to stand upright as the frame is turned. Rotation is how it stands when it lies flat.'))
    else if (name === 'sleepMark') page.push(note('A small moon over the picture while the frame sleeps.'))
    // What the picked one does, its warning and whose work it is (the credit
    // shows whenever it is picked), and that a new one restarts the frame.
    else if (name === 'epaperWaveform') page.push(note(`${waveform(picked)[2]} A new waveform restarts the frame.`))
    else if (name === 'clock' && read.wifi?.state === 'connected') page.push(note('Online, the clock follows network time.'))
    if (name === 'epaperWaveformOptions' && experimental(picked))
      page.push(
        note(
          `Pairs of name=value, a space apart; what is left out stays as the empty box shows. ${waveform(picked)[4]} New options restart the frame.`
        )
      )
  }
  // The keyboards and mice, under their switch while it is on.
  const bluetooth = read.bluetooth
  if (sect === S_BLUETOOTH && isObj(bluetooth) && bluetooth.on === true && bluetooth.devices != null) page.push(bluetoothCard(bluetooth))
  if (playing) page.push(playing)
  if (sect === S_SOUNDS && typeof read.volume !== 'number')
    page.push(
      note(
        heard(read).length
          ? "There is no frame volume here: each sound plays at its own level, and your device's volume is what you hear."
          : 'Nothing is playing.'
      )
    )
  return list(page)
}

// What its sizes are a share of: the panel's shorter edge up to 480, and in a
// window on a desktop a desktop's app's 400, so its letters keep their size
// there and a bigger window shows more of it.
function unitOf() {
  const edge = Math.round(Math.min(A.frame.width, A.frame.height) * (A.frame.scale || 1))
  return Math.min(edge, A.frame.inWindow ? 400 : 480)
}

// The page, at the place in the tree this one has (`slot`): the place before
// it left empty.
const placed = (page) => (S().slot === 1 ? [...page.map(() => <div className="hidden" />), ...page] : page)

// The list of a page: it scrolls, from its top when the page is another one.
const scroller = (c, body) => (
  <div className={`${c} overflow-y-auto`} scrollTop="0">
    {body}
  </div>
)

export function get(app, context) {
  enter(app)
  const width = context.targetWidth || context.imageWidth || app.frame.width
  const height = context.targetHeight || context.imageHeight || app.frame.height
  room = `${width} ${height}`
  const read = info()
  // Turned off while it showed: the frame's pages go with it.
  if (!read && (onFrame() || onKeys())) showPage(false)
  if (S().fresh === true) {
    set('fresh', null)
    set('slot', S().slot === 1 ? 0 : 1)
  }
  frameos.setNextSleep(UNWATCHED)

  const paper = !!app.frame.paper
  const unit = unitOf()
  const size = Math.min(clamp(div(unit * 4, 100), 14, 28), Math.max(div(width * 15, 100), 10))
  // Fewer than 11 of its letters across (a large render scale on a small
  // panel held upright): margins give way, a label is cut short and a row
  // says its name alone, so that Back and Save are always on the panel.
  const tight = !app.frame.round && width < size * 11
  L = { paper, size, tight, inset: tight ? div(width, 30) : size, pad: clamp(div(Math.min(unit, tight ? width : unit) * 4, 100), tight ? 4 : 8, 32), gap: size, line: div(size * 23, 10), color: app.frame.color !== false }
  // On glass with rounded corners (the panel's whole canvas, not a window or a
  // layout's hole) the page keeps clear of them: its margin at least as far in
  // as keeps a row's corner on the glass, the header's buttons where the glass
  // is at their top.
  const corners = context.cornerRadius || 0
  if (corners > 0) L.pad = Math.max(L.pad, cornerInset(corners))
  const buttonH = div(L.line * 4, 5)
  const ends = corners > 0 ? Math.max(L.pad, pillClear(corners, div(div(L.line * 3, 2) - buttonH, 2), buttonH)) : L.pad
  const frame = !!read && onFrame()
  const fields = frame ? frameFields(read) : []
  const sect = section()
  const keys = onKeys()
  // A sound that stops soon (its stop time, or Stop here) leaves the list
  // then: drawn again just after.
  if (frame && sect === S_SOUNDS && S().away !== true) {
    const now = Date.now()
    let soonest = 0
    for (const source of arr(read.soundSources)) {
      const at = isObj(source) && typeof source.stopAt === 'number' ? source.stopAt : 0
      if (at > now && at - now < UNWATCHED * 1000 && (!soonest || at < soonest)) soonest = at
    }
    if (soonest) frameos.setNextSleep(Math.max((soonest - now) / 1000 + 0.5, 0.5))
  }
  // Connecting a control plane, asking to unlink, a section: its own title.
  const title =
    frame && read.link != null ? 'Connect'
    : frame && S().unlinking === true ? 'Unlink'
    : frame && sect >= 0 && sect < SECTIONS.length ? SECTIONS[sect]
    : frame ? 'Frame settings'
    : keys ? 'Service keys'
    : sceneName(formScene())
  // Save on a page with something to save: the scene's form, the keys, and on
  // the frame page a section with fields. Lit while there is something to
  // save: after a Save it goes quiet, which is how the page says it took it.
  // Another scene picked on the scene's form is something to save: Save goes
  // there.
  const edits = frame ? S().frameValues : formOf().edited
  const saveLit = (isObj(edits) && Object.keys(edits).length > 0) || (!frame && !keys && !!S().picked)
  const saves = !frame || fields.length > 0
  // The scene's form reached from the frame page's Current scene row: Back
  // goes to that list, so it says Back.
  const listBehind = !frame && !!read && openedOnFrame()
  // A gear left of Save opens the frame page from a scene's form opened
  // straight over its scene, and no other page has one: on the frame's pages,
  // and the form their list opened, Back is the way.
  const gear = !!read && !frame && !keys && !listBehind && !panelWindow()
  const back = frame || keys || listBehind ? 'Back' : 'Cancel'
  const onBack = handler(() => stepBack())
  const onSave = handler(() => (onKeys() ? saveKeysPage() : onFrame() ? saveFrame(frameFields(info())) : save()))
  // The frame page has a window of its own on a desktop: it comes forward.
  const onGear = handler(() => (ownWindow() ? frameos.dispatch('sceneSettings', { page: 'frame' }) : showPage(true)))
  const root = `h-full${px('text', size)}${paper ? ' bg-white text-black' : ' bg-zinc-950 text-white'}`

  if (app.frame.round) {
    // A round panel's: the name in the top arc, Cancel and Save under it (the
    // gear between them), and the fields, or the frame page's rows, in a list
    // as wide as the circle is where the list ends, everything a little in
    // from the rim. With the keyboard up (on the circle's lower half) the name
    // makes way for the buttons and the list ends above the keys.
    const body = frame ? frameList(read, fields, width, height) : formList(2, div(L.gap, 2))
    const cx = div(width, 2)
    const cy = div(height, 2)
    const radius = Math.max(div(Math.min(width, height), 2) - ROUND_INSET, 8)
    const rowH = div(L.line * 4, 5)
    const keyboardTop = Math.min(typeof own().kb === 'number' ? own().kb : height, height)
    const typing = keyboardTop < height
    // The first row's top edge, where the circle is 45% of its width wide.
    let y = cy - chordHalf(radius, div(radius * 45, 100))
    let half = Math.max(chordHalf(radius, cy - y) - 2, 4)
    // The name is hidden, not left out: an element's key is its place in the
    // tree, and the field with the keyboard has to keep its own.
    const name = (
      <div className={`${at(cx - half, y, 2 * half, rowH)}${typing ? ' hidden' : ' flex items-center justify-center'}`}>
        <span className="truncate font-bold">{title}</span>
      </div>
    )
    if (!typing) y += rowH + div(L.gap, 2)
    half = Math.max(chordHalf(radius, cy - y) - 2, 4)
    const buttons = (
      <div className={`${at(cx - half, y, 2 * half, rowH)} flex items-center justify-center${px('gap', L.gap)}`}>
        {button(frame ? 'Back' : back, onBack, false)}
        {gear ? gearButton(false, onGear) : null}
        {saves ? button('Save', onSave, frame ? saveLit : true) : null}
      </div>
    )
    y += rowH + div(L.gap, 2)
    // As far below the centre as it starts above it, or to the keyboard.
    const bottom = typing ? keyboardTop - div(L.gap, 2) : 2 * cy - y
    half = Math.max(chordHalf(radius, Math.max(Math.abs(y - cy), Math.abs(bottom - cy))) - 2, 4)
    return (
      <div className={root} look="page">
        {placed([name, buttons, scroller(at(cx - half, y, 2 * half, Math.max(bottom - y, 1)), body)])}
      </div>
    )
  }

  // The scene's code (on the frame page's Layout the layout's), where the frame
  // holds the code editor, and none on the frame's other pages. On a desktop
  // the editor opens in a window of its own and these settings stay open in
  // theirs.
  const coded = !!codeOf(codeEditor())
  const onCode = handler(() => {
    const editor = codeEditor()
    const code = codeOf(editor)
    if (code) goTo(editor, { open: code }, true)
  })
  // The gear is named where there are about 31 of the text's size: the two
  // buttons, the title and the name (36 with the code button beside them).
  const header = (
    <div
      className={`shrink-0 flex items-center${px('h', div(L.line * 3, 2))}${px('px', ends)}${px('gap', tight ? 2 : div(L.gap, 2))}${paper ? ' border-b-2 border-black' : ' border-b border-zinc-800'}`}
      look="bar"
    >
      {button(back, onBack, false, ' shrink-0')}
      <span className="grow truncate text-center font-bold">{tight && saves ? '' : title}</span>
      {coded && !tight ? iconButton(false, CODE, onCode, true) : null}
      {gear ? gearButton(width >= size * (coded ? 36 : 31), onGear) : null}
      {saves ? button('Save', onSave, saveLit, ' shrink-0') : null}
    </div>
  )
  const body = frame ? frameList(read, fields, width, height) : formList(L.pad, L.pad)
  return (
    <div className={`flex flex-col ${root}`} look="page">
      {placed([header, scroller('flex-1', body)])}
    </div>
  )
}

// ------------------------------------------------------------- the scene

// No page and no edits: what the dispatcher hands over next (`handed`) is all
// it knows, and its page is a new one.
function startAfresh(handed) {
  if (onFrame()) hostAction('close')
  for (const key of KEPT) if (S()[key] != null) set(key, null)
  for (const key of HANDED) if (!(key in handed) && S()[key] != null) set(key, null)
  fresh()
  showName('Scene settings')
}

// What it hears changes its state alone: the dispatcher draws again when the
// state changed (the contract's `renderAfter`), so onEvent asks for nothing.
export function onEvent(app, context) {
  enter(app)
  const payload = context.payload || {}
  switch (context.event) {
    case 'setCurrentScene': {
      // Opened from a scene (the dispatcher always says which, `from`): afresh,
      // as an ESP32's close leaves it, with what the dispatcher read off that
      // scene (the runtime has put it in the state). Brought forward again
      // from a window, the switch says nothing and it is as it was left, edits
      // and all.
      const state = isObj(payload.state) ? payload.state : {}
      if ('from' in state) startAfresh(state)
      // It opens on the scene's form; with no scene showing there is nothing on
      // that one, and the frame page is what the status screen sent you here
      // for. Safe mode (no layout around it) is for a layout that left the
      // frame unusable: it opens on Layout.
      const safe = 'noLayout' in state
      if ((S().page == null || safe) && (!opener() || openedOnFrame()) && info()) showPage(true, (safe || openedOnLayout()) && layoutName() ? S_LAYOUT : -1)
      return false
    }
    case 'open':
      touch()
      set('wentBack', null)
      if (S().away === true) {
        // Brought forward from a window: the host's news for the frame page
        // again.
        set('away', null)
        if (onFrame()) hostAction('open')
      }
      return false
    case 'close': {
      // Sent back by the dispatcher (its command again from anyone, a layout's
      // close) is going back too.
      const done = S().wentBack === true || S().goneBack === true || !own().stay
      // Done: opened again, it starts afresh: no field has the keyboard, the
      // list is at its top, and it knows no scene until the dispatcher says.
      if (done) startAfresh({})
      else {
        // The focus went to a window beside it: it stays open there as it was,
        // and does not go back by itself.
        if (onFrame()) hostAction('close')
        set('away', true)
      }
      return false
    }
    case 'pointerDown':
      // A finger anywhere on it is somebody there.
      touch()
      return false
    case 'back':
      // The frame's back (a swipe in from the left, a Back key), as on a phone:
      // the keyboard has gone away first (the runtime's), then the frame page,
      // then the form, unsaved.
      if (stepBack()) return false
      touch()
      return true
  }
  return false
}
