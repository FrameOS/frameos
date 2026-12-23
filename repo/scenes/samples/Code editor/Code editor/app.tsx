// The code of the frame's scenes on its own screen (docs/code-editor.md): every
// scene as files (scene.json, each app's files, each code node's code), each
// file one colored text to scroll through and type into, and the control
// plane's AI to ask for a new scene or a change to the one open. Everything
// goes through frameos.code, which needs the "code" permission (installing the
// scene is the owner's yes) and the frame's settings allowed on its screen.
//
// Where it is (the scene open, the file, what it asked) is the private `spot`
// field, kept on disk. The files with their edits, what is being typed, where
// each file is scrolled to and the request are kept with frameos.remember, so
// they outlast an interpreter the frame let go. The scene settings' Code
// button opens it on a scene through the public field `open`.
//
// A folder of the frame's files opens too (VS Code's Open Folder): its tree in
// the explorer and any text file in it read and changed in the same editor.
// That is the asset calls (frameos.listAssets, readAsset, writeAsset), which
// need the "assets-write" permission and nothing of the frame page: the
// folders work where the scenes are off. A text file handed over by another
// scene (the Files app, through `settings.opens`) comes in the public field
// `file`, "<storage>:<path>": its folder opens with it.

const DRAFT = '\u0001draft' // the work's key for the AI's scene: no scene id has a \u0001
const FOLDER = '\u0002' // a folder's work key starts with it: `\u0002<storage>:<path>`

const WORDS = {
  no_plane: 'This frame has no control plane to ask: link it to a FrameOS backend or FrameOS Cloud.',
  ai_unavailable: "The control plane has no AI to ask (its OpenAI key, or the account's AI budget).",
  needs_owner:
    'This scene asks for more than the saved one could do (permissions or service keys). Install it from the control plane, where those are granted.',
  frame_has_own_scenes:
    'This frame has scenes its control plane does not hold, and this would remove them. Import them there first.',
  panel_locked: "The control plane has turned the settings on this frame's screen off.",
  rate_limited: 'Too many requests for now. Try again in a while.',
  plane_update_required: 'The control plane needs a newer FrameOS for this.',
  plane_unavailable: 'The control plane did not answer.',
  invalid_scene: 'That is not a scene this frame can hold.',
  invalid_layout: 'That layout is not one a frame can wear: a layout needs exactly one <yield />.',
  invalid_app_config: "An app's config.json is not valid JSON (no comments, no trailing commas).",
  scene_requires_compilation: 'That scene needs compiling, which only a deploy does.',
  timeout: 'The AI did not finish in time.',
  no_scene: 'The AI did not deliver a scene.',
  render_failed: "The AI's scene did not render on this frame.",
  render_out_of_memory: "The AI's scene needs more memory than this frame has.",
  empty_prompt: 'Say what the scene should do first.',
  invalid_answer: 'The control plane answered with something that is not a scene.',
  no_room: 'The frame has no memory to spare for that answer.',
  failed: 'That did not work.',
}
const say = (code) => WORDS[code] || `That did not work (${code}).`

const kept = (key, empty) => {
  const value = frameos.recall(key)
  return value === undefined || value === null ? empty : value
}

// ----------------------------------------------------------------- the code

function code(op, arg) {
  try {
    return { ok: true, value: frameos.code(op, arg) }
  } catch (e) {
    return { ok: false, why: String((e && e.message) || e).replace(/^frameos\.code: /, '') }
  }
}

// ---------------------------------------------------------------- the files

// A scene as files: scene.json without its apps and its code nodes' code,
// then `<app>/<file>` for every app's files and `code/<node>.js` for every
// code node's code.
export function filesOf(scene) {
  const files = {}
  const order = ['scene.json']
  const base = {}
  for (const key of Object.keys(scene)) if (key !== 'apps') base[key] = scene[key]
  base.nodes = (Array.isArray(scene.nodes) ? scene.nodes : []).map((node) => {
    if (!node || node.type !== 'code' || !node.data || typeof node.data.codeJS !== 'string') return node
    const data = { ...node.data }
    files[`code/${node.id}.js`] = data.codeJS
    order.push(`code/${node.id}.js`)
    delete data.codeJS
    return { ...node, data }
  })
  files['scene.json'] = JSON.stringify(base, null, 2)
  const apps = scene.apps && typeof scene.apps === 'object' ? scene.apps : {}
  for (const name of Object.keys(apps)) {
    const sources = (apps[name] && apps[name].sources) || {}
    for (const file of Object.keys(sources)) {
      if (typeof sources[file] !== 'string') continue
      files[`${name}/${file}`] = sources[file]
      order.push(`${name}/${file}`)
    }
  }
  // Code nodes after the apps: an app is what a scene is mostly made of.
  const codes = order.filter((f) => f.startsWith('code/'))
  return { files, order: [...order.filter((f) => !f.startsWith('code/')), ...codes] }
}

// The files back into the scene they came from: { scene } or { error }.
export function sceneOf(original, files) {
  let scene
  try {
    scene = JSON.parse(files['scene.json'])
  } catch (e) {
    return { error: `scene.json: ${String((e && e.message) || e)}` }
  }
  if (!scene || typeof scene !== 'object' || Array.isArray(scene)) return { error: 'scene.json: not an object' }
  const apps = {}
  const was = original.apps && typeof original.apps === 'object' ? original.apps : {}
  for (const name of Object.keys(was)) {
    const app = { ...was[name], sources: { ...((was[name] && was[name].sources) || {}) } }
    for (const file of Object.keys(app.sources)) {
      const text = files[`${name}/${file}`]
      if (typeof text === 'string') app.sources[file] = text
    }
    const config = app.sources['config.json']
    if (typeof config === 'string') {
      let parsed
      try {
        parsed = JSON.parse(config)
      } catch (e) {
        return { error: `${name}/config.json: ${String((e && e.message) || e)}` }
      }
      // What the scene carries beside the files follows config.json.
      for (const key of Object.keys(app)) {
        if (key !== 'sources' && parsed && key in parsed) app[key] = parsed[key]
      }
    }
    apps[name] = app
  }
  if (Object.keys(was).length) scene.apps = apps
  scene.nodes = (Array.isArray(scene.nodes) ? scene.nodes : []).map((node) => {
    const text = node && files[`code/${node.id}.js`]
    return typeof text === 'string' ? { ...node, data: { ...node.data, codeJS: text } } : node
  })
  return { scene }
}

// What no frame takes (docs/code-editor.md), said before a save: the plane
// and a frame with no plane would refuse it too. "" when it may go.
export function refusalOf(scene) {
  const id = scene && scene.id
  if (typeof id !== 'string' || !id || id.length > 127 || id.startsWith('system/')) return 'invalid_scene'
  const execution = scene.settings && scene.settings.execution
  return execution && execution !== 'interpreted' ? 'scene_requires_compilation' : ''
}

// -------------------------------------------------------------- the folders
//
// A folder open is a work like a scene's, its files read as they are opened
// (`files` holds those, by their path in the folder) and written back one by
// one on Save. Paths are the asset calls': from the top of a storage, without
// a slash at either end.

export const joinPath = (dir, name) => (dir ? `${String(dir).replace(/\/+$/, '')}/${name}` : String(name))
export const baseName = (path) => String(path || '').replace(/\/+$/, '').split('/').pop() || ''
export function parentOf(path) {
  const p = String(path || '').replace(/\/+$/, '')
  const at = p.lastIndexOf('/')
  return at < 0 ? '' : p.slice(0, at)
}
const extOf = (path) => {
  const name = baseName(path)
  const at = name.lastIndexOf('.')
  return at > 0 ? name.slice(at + 1).toLowerCase() : ''
}

// What no text editor opens: pictures, fonts, archives, sound and video.
const BINARY = new Set(
  'jpg jpeg png gif bmp webp qoi ppm ico tif tiff heic avif ttf otf ttc woff woff2 fosf zip gz tgz bz2 xz 7z epub pdf mp3 wav ogg flac m4a aac mp4 mov webm bin db sqlite'.split(' '),
)
export const isTextName = (path) => !BINARY.has(extOf(path))

// A name a new file or folder may have: no slash, no dot first (the listing
// hides those), not too long. '' when it may, else why not.
export function nameProblem(name) {
  const n = String(name || '').trim()
  if (!n) return 'Give it a name first.'
  if (/[\/\\]/.test(n)) return 'A name has no slashes.'
  if (n.startsWith('.')) return 'A name may not start with a dot.'
  if (n.length > 100) return 'That name is too long.'
  return ''
}

// The frame's storages: the assets folder, and beside it on an ESP32 with a
// card its internal storage (app.frame.storages, FrameOS 2026.11.11+).
function storagesOf(app) {
  const list = (Array.isArray(app.frame.storages) ? app.frame.storages : []).filter((s) => s && s.id)
  return list.length ? list : [{ id: 'assets', name: 'Assets' }]
}
const storageName = (app, id) => (storagesOf(app).find((s) => s.id === id) || { name: id }).name
const folderKey = (folder) => `${FOLDER}${folder.storage || 'assets'}:${folder.path || ''}`
const folderTitle = (app, folder) => (folder.path ? baseName(folder.path) : storageName(app, folder.storage))
// Where it is, said in full: "Assets › notes › 2025".
const folderPath = (app, folder) => [storageName(app, folder.storage), ...(folder.path ? folder.path.split('/') : [])].join(' › ')
// Only the assets folder is written to (writeAsset reaches it alone).
const writable = (folder) => (folder.storage || 'assets') === 'assets'

// A folder's own entries as the asset calls list them, folders (ending in
// "/") first, then files, each by name; kept until a refresh, a save, or
// half a minute (a listing is a walk of a card on an ESP32).
let lists = {}
const LIST_MS = 30 * 1000
export const forgetLists = () => {
  lists = {}
}
export function entriesIn(storage, dir) {
  const key = `${storage}:${dir}`
  const had = lists[key]
  if (had && Date.now() - had.at < LIST_MS) return had.entries
  const prefix = dir ? dir + '/' : ''
  let paths = []
  try {
    paths = frameos.listAssets(dir, { shallow: true, storage }) || []
  } catch (e) {
    paths = []
  }
  const seen = new Set()
  const entries = []
  for (const path of paths) {
    if (typeof path !== 'string' || !path.startsWith(prefix)) continue
    const rest = path.slice(prefix.length)
    const slash = rest.indexOf('/')
    const entry = slash >= 0 && slash < rest.length - 1 ? prefix + rest.slice(0, slash + 1) : path
    if (rest && !seen.has(entry)) {
      seen.add(entry)
      entries.push(entry)
    }
  }
  const byName = (a, b) => {
    const x = baseName(a).toLowerCase()
    const y = baseName(b).toLowerCase()
    return x < y ? -1 : x > y ? 1 : 0
  }
  entries.sort((a, b) => (a.endsWith('/') ? 0 : 1) - (b.endsWith('/') ? 0 : 1) || byName(a, b))
  lists[key] = { at: Date.now(), entries }
  return entries
}

// The explorer's rows for a folder: its entries, and the entries of every
// folder in it that is open, below that folder. At most ROWS_MAX of them,
// which a screen scrolls through and an ESP32 lays out.
const ROWS_MAX = 250
export function folderRows(storage, root, open) {
  const rows = []
  const prefix = root ? root + '/' : ''
  const walk = (dir, depth) => {
    for (const entry of entriesIn(storage, dir)) {
      if (rows.length >= ROWS_MAX) return
      const folder = entry.endsWith('/')
      const path = entry.replace(/\/$/, '')
      const rel = path.slice(prefix.length)
      const isOpen = folder && open.includes(rel)
      rows.push({ rel, name: baseName(path), depth, folder, open: isOpen })
      if (isOpen) walk(path, depth + 1)
    }
  }
  walk(root, 0)
  return rows
}

const kb = (bytes) => (bytes < 1024 ? `${bytes} bytes` : `${Math.round(bytes / 1024)} KB`)

// The file at `rel` read into the folder's work, once: '' when it is in,
// else why not.
function loadFile(app, work, rel) {
  if (typeof work.files[rel] === 'string') return ''
  const { storage, path } = work.folder
  const full = joinPath(path, rel)
  const name = baseName(rel)
  if (!isTextName(rel)) return `${name} is not a text file.`
  // Held whole while it is open: what the frame's memory allows.
  const limit = app.frame.embedded === true ? 256 * 1024 : 2 * 1024 * 1024
  let size = -1
  try {
    size = frameos.assetSize(full, { storage })
  } catch (e) {
    size = -1
  }
  if (size > limit) return `${name} is ${kb(size)}, more than this frame opens here (${kb(limit)}).`
  let text = null
  try {
    text = frameos.readAsset(full, { text: true, storage })
  } catch (e) {
    return `${name} could not be read: ${String((e && e.message) || e)}`
  }
  if (text === null && size === 0) text = ''
  if (typeof text !== 'string') return `${name} could not be read.`
  if (text.indexOf('\u0000') >= 0) return `${name} is not a text file.`
  work.files[rel] = text
  if (!work.order.includes(rel)) work.order.push(rel)
  setWork(work)
  return ''
}

// Every changed file written back: what to say.
function saveFolder(work) {
  fold(work)
  if (!writable(work.folder)) return 'Files here are read only: the frame writes to its assets folder alone.'
  const failed = []
  let saved = 0
  for (const rel of work.changed) {
    let ok = false
    try {
      ok = frameos.writeAsset(joinPath(work.folder.path, rel), String(work.files[rel] || ''), { text: true })
    } catch (e) {
      ok = false
    }
    if (ok) saved++
    else failed.push(rel)
  }
  work.changed = failed
  setWork(work)
  forgetLists() // sizes, a file made since
  if (failed.length) return `Could not save ${failed.map(baseName).join(', ')}.`
  return `Saved ${saved} file${saved === 1 ? '' : 's'}.`
}

// A new file (empty, and open) or folder in `dir` of the folder open:
// { rel } when it is there, else { error }.
export function create(work, kind, dir, name) {
  const why = nameProblem(name)
  if (why) return { error: why }
  const rel = joinPath(dir, String(name).trim())
  const full = joinPath(work.folder.path, rel)
  const storage = work.folder.storage
  let there = false
  try {
    there = frameos.assetExists(full, { storage })
  } catch (e) {
    there = false
  }
  if (there) return { error: `${baseName(rel)} is there already.` }
  let ok = false
  try {
    ok = kind === 'folder' ? frameos.makeAssetFolder(full, { storage }) : frameos.writeAsset(full, '', { text: true })
  } catch (e) {
    ok = false
  }
  forgetLists()
  if (!ok) return { error: `Could not make ${baseName(rel)}.` }
  if (kind !== 'folder') {
    work.files[rel] = ''
    if (!work.order.includes(rel)) work.order.push(rel)
    setWork(work)
  }
  return { rel }
}

// What is being worked on: the scene (or the draft) as it was read, its files
// with the edits, and which files changed. Kept here whole; remembered is only
// what cannot be read again (rememberedWork), and a recall reads the rest
// (workAgain).
let held = null
const setWork = (work) => {
  held = work
  frameos.remember('work', work ? rememberedWork(work) : null)
}

// What a recall cannot read again: which work it is, its files' order, the
// files changed and their text. A scene's source and a folder's other files
// are read again from the frame. Remembered whole, the work was one string
// twice a scene's size, and a reTerminal Sticky an hour into its day had no
// block for Browser's (227 KB; the frame bench, 2026-11-27).
export function rememberedWork(work) {
  const edits = {}
  for (const file of work.changed || []) if (typeof work.files[file] === 'string') edits[file] = work.files[file]
  return { key: work.key, folder: work.folder, order: work.order, changed: work.changed || [], edits }
}

// The work a recall gave back, whole again: the scene read anew and the edits
// laid over it; a folder's files are read as each opens (loadFile). null when
// there is nothing to go on (the scene or the draft is gone).
export function workAgain(kept) {
  if (!kept || typeof kept.key !== 'string') return null
  if (!kept.edits) return kept // remembered whole, before
  let work
  if (kept.key.startsWith(FOLDER)) {
    work = { key: kept.key, folder: kept.folder, files: {}, order: [], changed: [] }
  } else {
    const read = kept.key === DRAFT ? code('draft') : code('source', kept.key)
    if (!read.ok || !read.value) return null
    const { files, order } = filesOf(read.value)
    work = { key: kept.key, original: read.value, files, order, changed: [] }
  }
  for (const file of Object.keys(kept.edits)) work.files[file] = kept.edits[file]
  if (Array.isArray(kept.order)) work.order = kept.order
  work.changed = Array.isArray(kept.changed) ? kept.changed : []
  return work
}
// The work let go: another scene opened, a draft dropped, or a save to read
// back from the frame (which keeps where each file was scrolled to).
const dropWork = (keepPlaces = false) => {
  setWork(null)
  current = null
  frameos.remember('typing', null)
  if (!keepPlaces) {
    scrolls = {}
    frameos.remember('scrolls', null)
  }
}
function workFor(key) {
  if (!held) {
    held = workAgain(kept('work', null))
    // Typed before the interpreter was let go, and not folded back: folded now.
    const typing = kept('typing', null)
    if (held && typing && typing.key === held.key && typeof held.files[typing.file] === 'string') {
      const lines = held.files[typing.file].split('\n')
      lines.splice(typing.a, typing.span, ...String(typing.value).split('\n'))
      held.files[typing.file] = lines.join('\n')
      if (!held.changed.includes(typing.file)) held.changed.push(typing.file)
      setWork(held)
    }
    frameos.remember('typing', null)
  }
  if (held && held.key === key) return held
  if (key.startsWith(FOLDER)) {
    // A folder: nothing to read until a file opens.
    const at = key.indexOf(':')
    const fresh = { key, folder: { storage: key.slice(1, at), path: key.slice(at + 1) }, files: {}, order: [], changed: [] }
    setWork(fresh)
    return fresh
  }
  const read = key === DRAFT ? code('draft') : code('source', key)
  if (!read.ok) return { key, error: read.why }
  if (!read.value) return { key, error: key === DRAFT ? 'The draft is gone.' : 'This frame does not hold that scene.' }
  const { files, order } = filesOf(read.value)
  const fresh = { key, original: read.value, files, order, changed: [] }
  setWork(fresh)
  return fresh
}

// ----------------------------------------------------------------- the spot

function readSpot(app) {
  let spot = app.state.spot
  if (typeof spot === 'string') {
    try {
      spot = JSON.parse(spot)
    } catch (e) {
      spot = null
    }
  }
  return spot && typeof spot === 'object' ? spot : {}
}
const saveSpot = (spot) => frameos.setState('spot', spot)
// A change of where it is, from a handler: kept at once, since the next
// render reads the field again.
const set = (spot, change) => {
  Object.assign(spot, change)
  saveSpot(spot)
}

// Opened from the scene settings' Code button, on that scene; or by another
// scene on a text file, in its folder.
function opened(app, spot) {
  const file = app.state.file
  if (typeof file === 'string' && file) {
    frameos.setState('file', '')
    const at = file.indexOf(':')
    const named = at > 0 && ['assets', 'internal'].includes(file.slice(0, at))
    const storage = named ? file.slice(0, at) : 'assets'
    const path = named ? file.slice(at + 1) : file
    const slash = path.lastIndexOf('/')
    openFolder(spot, { storage, path: slash > 0 ? path.slice(0, slash) : '' })
    set(spot, { file: path.slice(slash + 1) })
  }
  const open = app.state.open
  if (typeof open !== 'string' || !open) return
  frameos.setState('open', '')
  if (spot.id === open && !spot.draft && !spot.folder) return
  set(spot, { view: 'code', id: open, draft: false, folder: null, file: 'scene.json', note: '' })
  dropWork()
}

// A folder opened as the work (the scene or draft open let go), and kept
// first among the folders opened lately.
function openFolder(spot, folder) {
  const was = (Array.isArray(spot.recent) ? spot.recent : []).filter(
    (f) => f && !(f.storage === folder.storage && f.path === folder.path),
  )
  forgetLists()
  dropWork()
  set(spot, {
    view: 'code',
    folder: { storage: folder.storage, path: folder.path },
    id: '',
    draft: false,
    file: '',
    expanded: [],
    at: '',
    naming: null,
    note: '',
    recent: [{ storage: folder.storage, path: folder.path }, ...was].slice(0, 5),
  })
}
function closeFolder(spot) {
  dropWork()
  set(spot, { view: 'list', folder: null, file: '', expanded: [], naming: null, note: '' })
}

// ----------------------------------------------------------------- the look
//
// A code editor's workbench, after VS Code's Dark+: an activity bar, the
// explorer with the scenes by category or the scene's files, a tab bar with
// the editor's actions and breadcrumbs over the code, and a status bar. No
// title bar: a desktop's window has its own, and the activity bar is the way
// back to the scenes. Text is the size other windows
// use (13 px, the frame's render scale makes it bigger on a big screen), and
// the code is colored by kind, in Cascadia Mono where the frame has it in its
// fonts (a Pi), else in its own face. Lines are not wrapped, as in VS Code: a
// long one scrolls sideways. A narrow screen drops
// the activity bar and the explorer for a select of the files; e-paper and a
// grey panel are black on white, the code uncolored.

const DARK = {
  activity: 'bg-[#333333]',
  activityOn: 'text-white border-l-2 border-white',
  activityOff: 'text-[#858585] active:text-white border-l-2 border-[#333333]',
  side: 'bg-[#252526] text-[#cccccc]',
  sideHead: 'text-[#bbbbbb]',
  row: 'active:bg-[#2a2d2e]',
  rowOn: 'bg-[#37373d] text-white',
  tabs: 'bg-[#252526]',
  tab: 'bg-[#1e1e1e] text-white',
  crumbs: 'bg-[#1e1e1e] text-[#a9a9a9]',
  editor: 'bg-[#1e1e1e] text-[#d4d4d4]',
  gutter: 'text-[#858585]',
  status: 'bg-[#007acc] text-white',
  statusDraft: 'bg-[#68217a] text-white',
  button: 'bg-[#3a3d41] text-white active:bg-[#45494e]',
  primary: 'bg-[#0e639c] text-white active:bg-[#1177bb]',
  off: 'text-[#6f6f6f]',
  field: 'bg-[#313131] text-[#cccccc] border border-[#3c3c3c] focus:border-[#007fd4]',
  link: 'text-[#3794ff]',
  dim: 'text-[#9d9d9d]',
  changed: 'text-[#e2c08d]',
  toast: 'bg-[#252526] text-[#cccccc] border border-[#454545]',
  info: 'bg-[#252526] text-[#cccccc] border-l-2 border-[#3794ff]',
  line: 'border-[#2b2b2b]',
}
const INK = {
  activity: 'bg-white border-r-2 border-black',
  activityOn: 'bg-black text-white',
  activityOff: 'text-black',
  side: 'bg-white text-black border-r-2 border-black',
  sideHead: 'text-black font-bold',
  row: '',
  rowOn: 'bg-black text-white',
  tabs: 'bg-white border-b-2 border-black',
  tab: 'bg-white text-black font-bold',
  crumbs: 'bg-white text-black',
  editor: 'bg-white text-black',
  gutter: 'text-black',
  status: 'bg-black text-white',
  statusDraft: 'bg-black text-white',
  button: 'bg-white text-black border-2 border-black',
  primary: 'bg-black text-white',
  off: 'text-black opacity-40',
  field: 'bg-white text-black border-2 border-black',
  link: 'text-black underline',
  dim: 'text-black',
  changed: 'text-black font-bold',
  toast: 'bg-white text-black border-2 border-black',
  info: 'bg-white text-black border-l-4 border-black',
  line: 'border-black',
}

const MONO = 'font-[Cascadia_Mono]'

// What a kind of token is drawn in (Dark+).
const COLORS = {
  k: 'text-[#569cd6]', // const, function, true
  c: 'text-[#c586c0]', // return, if, import
  s: 'text-[#ce9178]', // strings
  n: 'text-[#b5cea8]', // numbers
  m: 'text-[#6a9955]', // comments
  f: 'text-[#dcdcaa]', // a function called
  t: 'text-[#4ec9b0]', // a type, a component
  v: 'text-[#9cdcfe]', // a variable, a JSON key
  p: 'text-[#d4d4d4]', // the rest
}

// A panel twice a laptop's size or more at render scale 1 (a 13.3" e-paper
// at 1200x1600) is drawn twice as large: the workbench laid out at half the
// size and every length in what get() returns doubled (zoomTree), so it fills
// the panel, not its corner. In a window smaller than the panel it stays as it
// is, as other windows do.
let Z = 1

function lookOf(app, context) {
  const ink = app.frame.paper === true || app.frame.color === false
  const turned = (app.frame.rotate || 0) % 180 !== 0
  const room = roundRoom(app, context)
  const roomWidth = room ? room.side : (context && context.imageWidth) || (turned ? app.frame.height : app.frame.width)
  const roomHeight = room ? room.side : (context && context.imageHeight) || (turned ? app.frame.width : app.frame.height)
  const panelShort = Math.min(app.frame.width || roomWidth, app.frame.height || roomHeight)
  const panelLong = Math.max(app.frame.width || roomWidth, app.frame.height || roomHeight)
  const whole = Math.min(roomWidth, roomHeight) >= panelShort - 2 && Math.max(roomWidth, roomHeight) >= panelLong - 2
  Z = !room && whole && panelShort >= 900 ? 2 : 1
  const width = Math.floor(roomWidth / Z)
  const height = Math.floor(roomHeight / Z)
  const size = 13
  wideShown = width >= 600
  // Clear of the glass's rounded corners (context.cornerRadius, in the UI's
  // pixels; docs/scene-guide.md "Rounded corners"): a bar's ends in by
  // `ends`, the first row of a page down by `inset`.
  const corner = room ? 0 : ((context && context.cornerRadius) || 0) / Z
  return {
    ink,
    width,
    height,
    size,
    ends: Math.ceil(corner * 0.6),
    inset: Math.ceil(corner * 0.35),
    c: ink ? INK : DARK,
    wide: width >= 600,
    rowH: 19, // VS Code's line height for 13 px
    tabH: 35,
    statusH: 22,
    activityW: 44,
    sideW: Math.round(Math.min(260, Math.max(170, width * 0.24))),
  }
}

const Icon = ({ d, size = 22, stroke = false }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" className={`shrink-0 w-[${size}px] h-[${size}px]`}>
    {stroke ? (
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    ) : (
      <path d={d} fill="currentColor" />
    )}
  </svg>
)
const FILES_ICON = 'M13.5 3H6.5a1.5 1.5 0 0 0-1.5 1.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8.5zM13.5 3v5.5H19'
const SCENES_ICON = 'M4 5h16M4 10h16M4 15h10M4 20h7'
const AI_ICON = 'M12 2.5l2.1 6.4 6.4 2.1-6.4 2.1L12 19.5l-2.1-6.4L3.5 11l6.4-2.1zM19 16l.9 2.1L22 19l-2.1.9L19 22l-.9-2.1L16 19l2.1-.9z'
const OPEN = 'M7 10l5 5 5-5'
const CLOSED = 'M10 7l5 5-5 5'
export const FOLDER_ICON = 'M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z'
export const NEW_FILE_ICON = 'M13.5 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8.5zM13.5 3v5.5H19M12 11.5v6M9 14.5h6'
export const NEW_FOLDER_ICON = 'M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5zM12 10v6M9 13h6'
export const REFRESH_ICON = 'M19 12a7 7 0 1 1-2.05-4.95M19 4v4h-4'
export const CLOSE_ICON = 'M6 6l12 12M18 6L6 18'

function Button({ look, label, onClick, primary = false, off = false }) {
  return (
    <div
      className={`shrink-0 flex items-center justify-center h-[22px] px-[10px] rounded-[2px] text-[12px] whitespace-nowrap ${
        off ? look.c.off : primary ? look.c.primary : look.c.button
      }`}
      onClick={off ? undefined : onClick}
    >
      {label}
    </div>
  )
}

// The activity bar: the scenes, the folders, the files open, the AI.
function ActivityBar({ look, spot, facts, open }) {
  const item = (on, d, onClick, stroke = true) => (
    <div className={`flex items-center justify-center w-[${look.activityW}px] h-[44px] ${on ? look.c.activityOn : look.c.activityOff}`} onClick={onClick}>
      <Icon d={d} stroke={stroke} size={22} />
    </div>
  )
  return (
    <div className={`shrink-0 flex flex-col w-[${look.activityW}px] ${look.c.activity}`}>
      {item(spot.view === 'list', SCENES_ICON, () => set(spot, { view: 'list', note: '' }))}
      {item(spot.view === 'folders', FOLDER_ICON, () => pickFolder(spot))}
      {open ? item(spot.view === 'code', FILES_ICON, () => set(spot, { view: 'code', note: '' })) : null}
      {facts.ask && !spot.folder ? item(spot.view === 'ask', AI_ICON, () => set(spot, { view: 'ask', note: '' }), false) : null}
    </div>
  )
}
// Open folder: the folders of the frame's storages, from where it was last.
function pickFolder(spot) {
  forgetLists()
  set(spot, { view: 'folders', note: '' })
}

const SideHead = ({ look, text, ends = 0 }) => (
  <div className={`shrink-0 flex items-center h-[35px] px-[${Math.max(20, ends)}px] text-[11px] ${look.c.sideHead}`}>{text}</div>
)

// A row of the explorer: a scene, a folder or a file.
function Row({ look, depth = 0, on = false, label, badge, icon = null, color, chevron = false, closed = false, dim = false, mark = '', onClick }) {
  return (
    <div
      className={`shrink-0 flex items-center gap-[6px] h-[22px] pl-[${8 + depth * 12}px] pr-[10px] text-[13px] ${on ? look.c.rowOn : look.c.row}`}
      onClick={onClick}
    >
      {chevron || closed ? <Icon d={closed ? CLOSED : OPEN} stroke size={14} /> : <span className={`shrink-0 w-[14px]`} />}
      {icon}
      {badge ? <span className={`shrink-0 text-[10px] font-bold ${look.ink ? '' : color || ''}`}>{badge}</span> : null}
      <span className={`flex-1 min-w-0 truncate ${on ? '' : dim ? look.c.off : color && !badge ? color : ''}`}>{label}</span>
      {mark ? <span className={`shrink-0 text-[12px] ${on ? '' : color}`}>{mark}</span> : null}
    </div>
  )
}

// What kind of file it is: its badge, its color, its language.
function kindOf(file) {
  const ext = (file.match(/\.([a-z]+)$/i) || ['', ''])[1].toLowerCase()
  if (ext === 'json') return { badge: '{}', color: 'text-[#cbcb41]', lang: 'JSON' }
  if (ext === 'tsx') return { badge: 'TSX', color: 'text-[#519aba]', lang: 'TypeScript JSX' }
  if (ext === 'ts') return { badge: 'TS', color: 'text-[#519aba]', lang: 'TypeScript' }
  if (ext === 'jsx') return { badge: 'JSX', color: 'text-[#cbcb41]', lang: 'JavaScript JSX' }
  if (ext === 'js') return { badge: 'JS', color: 'text-[#cbcb41]', lang: 'JavaScript' }
  if (ext === 'nim') return { badge: 'NIM', color: 'text-[#e8c33f]', lang: 'Nim' }
  // A folder's other files: named, not colored.
  if (ext === 'md' || ext === 'markdown') return { badge: 'MD', color: 'text-[#519aba]', lang: 'Markdown' }
  if (ext === 'css') return { badge: 'CSS', color: 'text-[#519aba]', lang: 'CSS' }
  if (ext === 'html' || ext === 'htm') return { badge: '<>', color: 'text-[#e37933]', lang: 'HTML' }
  if (ext === 'svg' || ext === 'xml') return { badge: '<>', color: 'text-[#e37933]', lang: ext.toUpperCase() }
  if (ext === 'py') return { badge: 'PY', color: 'text-[#519aba]', lang: 'Python' }
  if (ext === 'sh') return { badge: '$', color: 'text-[#89e051]', lang: 'Shell Script' }
  if (ext === 'yaml' || ext === 'yml') return { badge: 'YML', color: 'text-[#a074c4]', lang: 'YAML' }
  if (ext === 'csv') return { badge: 'CSV', color: 'text-[#89e051]', lang: 'CSV' }
  return { badge: '·', color: '', lang: 'Plain Text' }
}
// The languages the tokens are read for; the rest are plain text in color.
const COLORED = new Set(['JSON', 'TypeScript JSX', 'TypeScript', 'JavaScript JSX', 'JavaScript', 'Nim'])

// The scene's files as a tree: scene.json, then a folder per app and `code`.
function treeOf(order) {
  const rows = []
  let folder = null
  for (const file of order) {
    const at = file.indexOf('/')
    const dir = at < 0 ? '' : file.slice(0, at)
    if (dir && dir !== folder) rows.push({ folder: dir })
    folder = dir
    rows.push({ file, name: at < 0 ? file : file.slice(at + 1), depth: dir ? 1 : 0 })
  }
  return rows
}

function Explorer({ look, spot, work, file, title }) {
  return (
    <div className={`shrink-0 flex flex-col w-[${look.sideW}px] min-h-0 ${look.c.side}`}>
      <SideHead look={look} text="EXPLORER" />
      <div className={`shrink-0 flex items-center h-[22px] px-[8px] text-[11px] font-bold ${look.c.sideHead}`}>
        <Icon d={OPEN} stroke size={14} />
        <span className="min-w-0 truncate pl-[2px]">{String(title).toUpperCase()}</span>
      </div>
      <div className="flex flex-col flex-1 min-h-0 overflow-y-auto">
        {treeOf(work.order).map((row) =>
          row.folder ? (
            <Row look={look} depth={1} label={row.folder} chevron />
          ) : (
            <Row
              look={look}
              depth={row.depth + 1}
              on={row.file === file}
              label={row.name}
              mark={work.changed.includes(row.file) ? 'M' : ''}
              badge={kindOf(row.file).badge}
              color={work.changed.includes(row.file) ? look.c.changed : kindOf(row.file).color}
              onClick={() => set(spot, { file: row.file })}
            />
          ),
        )}
      </div>
    </div>
  )
}

// A list of scenes in groups by their category (`category` on each entry of
// app.frame.scenes: the scene's settings.category, its name, "Photos"): one
// group under each name, System first (the frame's own apps), the others by
// name whatever the case, and the scenes with none (or "Other") last, as Other.
// Where no scene has one, one group with no title: the list as it always was.
// Every desktop with a list of scenes has this same function.
function grouped(scenes) {
  const nameOf = (scene) => {
    const name = typeof scene.category === 'string' ? scene.category.trim() : ''
    return name.toLowerCase() === 'other' ? '' : name
  }
  const names = []
  for (const scene of scenes) {
    const name = nameOf(scene)
    if (name && !names.includes(name)) names.push(name)
  }
  if (!names.length) return [{ title: null, scenes }]
  names.sort((a, b) => {
    const x = a.toLowerCase()
    const y = b.toLowerCase()
    if ((x === 'system') !== (y === 'system')) return x === 'system' ? -1 : 1
    return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0
  })
  const groups = names.map((title) => ({ title, scenes: scenes.filter((scene) => nameOf(scene) === title) }))
  const rest = scenes.filter((scene) => !nameOf(scene))
  if (rest.length) groups.push({ title: 'Other', scenes: rest })
  return groups
}
// A scene's own icon (`icon` on its entry of app.frame.scenes, docs/scene-icons.md):
// one path in a 24 box, filled in the color of the text around it, `size` wide
// and high (a length); null where the scene has none, and the desktop draws its
// own. Every desktop that draws its scenes' icons has this same function.
function ownIcon(scene, size) {
  if (!scene || typeof scene.icon !== 'string' || !scene.icon) return null
  return (
    <svg viewBox="0 0 24 24" className={`shrink-0 w-[${size}] h-[${size}]`}>
      <path d={scene.icon} fill="currentColor" />
    </svg>
  )
}

// The frame's scenes as the explorer's tree: a folder per category.
function SceneList({ app, look, spot, onOpen, flat = false }) {
  const list = (Array.isArray(app.frame.scenes) ? app.frame.scenes : []).filter((s) => s && s.id)
  const rows = []
  for (const group of grouped(list)) {
    if (group.title) rows.push(<Row look={look} depth={0} label={group.title} chevron />)
    for (const scene of group.scenes) {
      rows.push(
        <Row
          look={look}
          depth={group.title ? 1 : 0}
          on={scene.id === spot.id}
          label={scene.name || scene.id}
          icon={ownIcon(scene, '14px') || <span className="shrink-0 w-[14px]" />}
          onClick={() => onOpen(scene.id)}
        />,
      )
    }
  }
  return (
    <div className={flat ? 'flex flex-col' : 'flex flex-col flex-1 min-h-0 overflow-y-auto'}>
      {rows}
      {list.length ? null : <div className={`p-[12px] text-[13px] ${look.c.dim}`}>This frame lists no scenes here.</div>}
    </div>
  )
}

function StatusBar({ look, left, right, draft }) {
  return (
    <div className={`shrink-0 flex items-center gap-[14px] h-[${look.statusH}px] px-[${Math.max(10, look.ends)}px] text-[12px] ${draft ? look.c.statusDraft : look.c.status}`}>
      {left.map((text) => (
        <span className="shrink-0 whitespace-nowrap">{text}</span>
      ))}
      <span className="flex-1" />
      {right.map((item) =>
        typeof item === 'string' ? <span className="shrink-0 whitespace-nowrap">{item}</span> : item,
      )}
    </div>
  )
}

// A notification over the bottom right corner; a tap puts it away.
function Toast({ look, spot }) {
  if (!spot.note) return null
  const width = Math.min(380, look.width - 24)
  return (
    <div
      className={`absolute right-[12px] bottom-[${look.statusH + 12}px] w-[${width}px] flex items-start gap-[8px] p-[10px] text-[13px] leading-snug ${look.c.toast}`}
      onClick={() => set(spot, { note: '' })}
    >
      <span className="flex-1 min-w-0">{spot.note}</span>
      <span className={look.c.dim}>✕</span>
    </div>
  )
}

// ----------------------------------------------------------------- the code

const KEYWORDS = new Set(
  'const let var function class new typeof instanceof in of this null undefined true false async void delete extends static get set interface type enum as'.split(' '),
)
const CONTROL = new Set('return if else for while do switch case break continue throw try catch finally import export from default await yield'.split(' '))
const TOKEN = /(\/\/.*)|(\/\*.*?(?:\*\/|$))|("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|`(?:[^`\\]|\\.)*`?)|(\b\d[\d_]*(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)|(\s+)|(.)/g

// One line as tokens [{t, k}], and whether a block comment is still open after it.
export function tokensOf(line, lang, inComment) {
  const out = []
  let at = 0
  if (inComment) {
    const end = line.indexOf('*/')
    if (end < 0) return { tokens: [{ t: line, k: 'm' }], open: true }
    out.push({ t: line.slice(0, end + 2), k: 'm' })
    at = end + 2
  }
  const json = lang === 'JSON'
  const plain = lang === 'Plain Text'
  let open = false
  TOKEN.lastIndex = at
  let m
  let prev = ''
  while (at < line.length && (m = TOKEN.exec(line))) {
    at = TOKEN.lastIndex
    const t = m[0]
    let k = 'p'
    if (plain) k = 'p'
    else if (m[1] && !json) k = 'm'
    else if (m[2] && !json) {
      k = 'm'
      open = !t.endsWith('*/') || t.length < 4
    } else if (m[3]) k = json && /^\s*:/.test(line.slice(at)) ? 'v' : 's'
    else if (m[4]) k = 'n'
    else if (m[5]) {
      if (json) k = KEYWORDS.has(t) ? 'k' : 'p'
      else if (CONTROL.has(t)) k = 'c'
      else if (KEYWORDS.has(t)) k = 'k'
      else if (prev === '<' || prev === '</') k = /^[A-Z]/.test(t) ? 't' : 'k'
      else if (/^\s*\(/.test(line.slice(at))) k = 'f'
      else if (/^[A-Z]/.test(t)) k = 't'
      else k = 'v'
    }
    if (!/^\s+$/.test(t)) prev = prev === '<' && t === '/' ? '</' : t
    const last = out[out.length - 1]
    if (last && last.k === k) last.t += t
    else out.push({ t, k })
  }
  return { tokens: out, open }
}

// ------------------------------------------------------------ the file open
//
// A file is one box that scrolls, as tall as all its lines, holding only the
// lines around where it is scrolled to (the screen showing and a screen above
// and below) as one <textarea>: colored by the spans inside it, typed into
// where it is tapped, its lines never wrapped (it scrolls sideways), the line
// numbers beside it. Spacers stand in for the lines above and below, and
// scrolling slides the window (onScroll). A window changes at one end at a
// time, so the field keeps its caret on the text it was in (docs/jsx-ui.md
// "Fields and the keyboard"), and a 2,000-line app is a hundred lines to lay
// out on an ESP32.

const ROW = 19 // VS Code's line height for 13 px
const PAD = 4 // above the first line

// The file open: its lines (the truth while it is typed into, folded back into
// the work's text when the window moves), the window [a, b) in the field, how
// many lines of the folded text the window stood for (`span`), whether it was
// typed into since (`dirty`), and the lines' tokens as far as they were read.
let current = null

// Where each file was scrolled to, by the work and the file.
let scrolls = null
let wideShown = false // the explorer beside the editor (a wide room)
const scrollsKept = () => scrolls || (scrolls = kept('scrolls', {}))

function docFor(work, file) {
  if (current && current.key === work.key && current.file === file) return current
  if (current && current.key === work.key) fold(work)
  const lines = String(work.files[file] || '').split('\n')
  current = { key: work.key, file, lines, a: -1, b: -1, span: 0, dirty: false, opens: [false], toks: [], ver: 0, rows: [], w: 0, wrap: true, rowsVer: 0 }
  return current
}

// What was typed, into the work's text (before the window moves, a save, an
// ask, another file).
function fold(work) {
  if (!current || !current.dirty || current.key !== work.key) return
  work.files[current.file] = current.lines.join('\n')
  if (!work.changed.includes(current.file)) work.changed.push(current.file)
  current.dirty = false
  setWork(work)
  frameos.remember('typing', null)
}

// The window for the line at the top of the screen and a screen of `fit`
// lines: a screen above it and below it. A window that does not reach that far
// grows at one end; one far longer than it shrinks at the other; one with
// nothing in common with it (a jump) is set anew.
function slide(work, doc, first, fit) {
  const n = doc.lines.length
  const want = [Math.max(0, first - fit), Math.min(n, first + 2 * fit + 1)]
  let { a, b } = doc
  if (a < 0 || b > n || want[1] <= a || want[0] >= b) [a, b] = want
  else if (want[0] < a) a = want[0]
  else if (want[1] > b) b = want[1]
  else if (b - a > 6 * fit) {
    if (first - a > b - first - fit) a = want[0]
    else b = want[1]
  }
  if (a === doc.a && b === doc.b) return
  fold(work)
  Object.assign(doc, { a, b, span: b - a })
  doc.ver++
}

// Line i's tokens, and whether a block comment is open at its start: read in
// order from the file's first line once, kept until an edit above them.
function tokensAt(doc, i, lang) {
  while (doc.opens.length <= i) {
    const j = doc.opens.length - 1
    const read = tokensOf(doc.lines[j], lang, doc.opens[j])
    doc.toks[j] = read.tokens
    doc.opens.push(read.open)
  }
  if (!doc.toks[i]) doc.toks[i] = tokensOf(doc.lines[i], lang, doc.opens[i]).tokens
  return doc.toks[i]
}

// What the field holds, colored: the tokens of the window's lines as spans
// (the rest as text), the same render after render until it changes.
function colored(doc, lang, look) {
  if (look.ink || !COLORED.has(lang)) return null
  if (doc.shown && doc.shown.ver === doc.ver) return doc.shown.nodes
  const nodes = []
  for (let i = doc.a; i < doc.b; i++) {
    for (const token of tokensAt(doc, i, lang)) {
      nodes.push(token.k === 'p' ? token.t : <span className={COLORS[token.k]}>{token.t}</span>)
    }
    if (i < doc.b - 1) nodes.push('\n')
  }
  doc.shown = { ver: doc.ver, nodes }
  return nodes
}

// Wrapped lines (on unless the status bar's Wrap is off): how many rows each
// line takes is measured as the field would set it (frameos.measureText, the
// same typesetting) for the lines the window holds, and guessed from its
// length for the rest. Where a line starts is the rows above it, summed.
function wrapFor(doc, wrap, width, look) {
  if (doc.wrap === wrap && doc.w === width) return
  Object.assign(doc, { wrap, w: width, rows: [] })
  doc.rowsVer++
}
const rowsAt = (doc, i, look) =>
  doc.rows[i] || (doc.wrap ? Math.max(1, Math.ceil((doc.lines[i].length * look.size * 0.6) / doc.w)) : 1)

// Line i's first row from the top, for every line and the end: kept until a
// line is measured or typed.
function rowSums(doc, look) {
  if (doc.sums && doc.sumsVer === doc.rowsVer && doc.sums.length === doc.lines.length + 1) return doc.sums
  const sums = [0]
  for (let i = 0; i < doc.lines.length; i++) sums.push(sums[i] + rowsAt(doc, i, look))
  doc.sums = sums
  doc.sumsVer = doc.rowsVer
  return sums
}

// The line at row `row` (the last whose first row is at or above it).
function lineAtRow(sums, row) {
  let lo = 0
  let hi = sums.length - 2
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (sums[mid] <= row) lo = mid
    else hi = mid - 1
  }
  return Math.max(0, lo)
}

// The window's lines measured. What the lines between the window's top and
// the screen's grew or shrank by (a guess put right) comes back in rows, for
// the box to scroll by so the screen does not move.
function measure(doc, first, look) {
  if (!doc.wrap) return 0
  const need = []
  for (let i = doc.a; i < doc.b; i++) if (!doc.rows[i]) need.push(i)
  if (!need.length) return 0
  const was = need.map((i) => rowsAt(doc, i, look))
  // Measured at the size it is drawn (Z: a big panel's lengths doubled).
  const heights = frameos.measureText(need.map((i) => doc.lines[i]), {
    className: `${MONO} text-[${look.size * Z}px] leading-[${ROW * Z}px]`,
    width: doc.w * Z,
  })
  let moved = 0
  need.forEach((i, k) => {
    doc.rows[i] = Math.max(1, Math.round((heights[k] || ROW * Z) / (ROW * Z)))
    if (i < first) moved += doc.rows[i] - was[k]
  })
  doc.rowsVer++
  return moved
}

// The field typed into: its lines in place of the window's. Only the lines
// the edit changed are measured again (and read for tokens from the first of
// them): the rest keep their rows, which the box was laid out with. Were they
// guessed again, the next measure would take guess and measure apart for a
// correction and scroll the box by it, on every key (a 400-line file on a
// small screen jumped at each change).
export function typed(work, doc, text) {
  const lines = String(text).split('\n')
  const span = doc.b - doc.a
  let head = 0
  while (head < span && head < lines.length && doc.lines[doc.a + head] === lines[head]) head++
  let tail = 0
  while (tail < span - head && tail < lines.length - head && doc.lines[doc.b - 1 - tail] === lines[lines.length - 1 - tail]) tail++
  const from = doc.a + head
  const now = lines.slice(head, lines.length - tail)
  doc.lines.splice(from, span - head - tail, ...now)
  doc.rows.splice(from, span - head - tail, ...new Array(now.length)) // measured again
  doc.b = doc.a + lines.length
  doc.opens.length = Math.min(doc.opens.length, from + 1)
  doc.toks.length = Math.min(doc.toks.length, from)
  doc.rowsVer++
  doc.dirty = true
  doc.ver++
  frameos.remember('typing', { key: doc.key, file: doc.file, a: doc.a, span: doc.span, value: String(text) })
  if (!work.changed.includes(doc.file)) {
    work.changed.push(doc.file)
    setWork(work)
  }
}

// ---------------------------------------------------------------- the pages

// Nothing open: the frame's scenes, and a start for a new one.
function Home({ app, look, spot, facts, asking }) {
  const openScene = (id) => {
    set(spot, { view: 'code', id, draft: false, folder: null, file: 'scene.json', note: '' })
    dropWork()
  }
  // A small room (a watch, the square inside a round panel): a smaller title
  // and no line under it, so its first screen holds what to do, and the page
  // scrolls above the status bar, the scenes' list with it.
  const small = !look.wide && (look.height < 300 || look.width < 260)
  // The scenes need the frame page; without it, why not, where they would be.
  const scenes = facts.none ? (
    <span className={`${small ? 'pt-[2px]' : 'p-[12px]'} text-[13px] leading-snug ${look.c.dim}`}>{facts.none}</span>
  ) : (
    <SceneList app={app} look={look} spot={spot} onOpen={openScene} flat={small} />
  )
  const link = (d, text, onClick) => (
    <div className={`flex items-center gap-[6px] text-[13px] ${look.c.link}`} onClick={onClick}>
      <Icon d={d} size={14} stroke={d !== AI_ICON} />
      <span className="min-w-0 truncate">{text}</span>
    </div>
  )
  const recent = (Array.isArray(spot.recent) ? spot.recent : []).filter((f) => f && typeof f.storage === 'string').slice(0, look.wide ? 5 : 3)
  const pad = look.wide ? 40 : small ? 12 : 16
  const welcome = (
    <div className={`flex flex-col flex-1 min-w-0 min-h-0 ${small ? 'overflow-y-auto' : ''} gap-[${small ? 4 : 6}px] pt-[${Math.max(pad, look.inset)}px] px-[${pad}px] pb-[${pad}px] ${look.c.editor}`}>
      <span className={`text-[${small ? 21 : 26}px] font-light`}>Code editor</span>
      {small ? null : (
        <span className={`text-[14px] ${look.c.dim}`}>The code of this frame's scenes, and the files in its folders</span>
      )}
      <span className={`pt-[${small ? 6 : 18}px] text-[15px]`}>Start</span>
      {facts.ask ? (
        link(AI_ICON, 'New scene with AI', () => set(spot, { view: 'ask', id: '', draft: false, folder: null, note: '' }))
      ) : facts.none ? null : (
        <span className={`text-[13px] ${look.c.dim}`}>A frame with a control plane can ask its AI for scenes.</span>
      )}
      {link(FOLDER_ICON, 'Open folder…', () => pickFolder(spot))}
      {recent.length ? <span className={`pt-[${small ? 8 : 14}px] text-[15px]`}>Recent</span> : null}
      {recent.map((folder) => link(FOLDER_ICON, folderPath(app, folder), () => openFolder(spot, folder)))}
      {look.wide && facts.none ? null : <span className={`pt-[${small ? 6 : 14}px] text-[15px]`}>Open</span>}
      {look.wide ? (
        facts.none ? null : (
          <span className={`text-[13px] leading-snug ${look.c.dim}`}>Pick a scene in the explorer to read its files and change them.</span>
        )
      ) : (
        scenes
      )}
    </div>
  )
  const list = Array.isArray(app.frame.scenes) ? app.frame.scenes : []
  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="flex flex-1 min-h-0">
      {look.wide ? <ActivityBar look={look} spot={spot} facts={facts} open={!!spot.folder} /> : null}
      {look.wide ? (
        <div className={`shrink-0 flex flex-col w-[${look.sideW}px] min-h-0 ${look.c.side}`}>
          <SideHead look={look} text="SCENES" />
          {scenes}
        </div>
      ) : null}
      {asking ? <Ask look={look} spot={spot} facts={facts} work={null} /> : welcome}
      </div>
      <StatusBar look={look} left={[`${list.length} scene${list.length === 1 ? '' : 's'}`]} right={[facts.busy === 'ask' ? 'Asking the AI…' : facts.previewOnly ? 'Read only in the preview' : '']} />
    </div>
  )
}

// The request to the AI: a new scene, or a change to the one open.
function Ask({ look, spot, facts, work }) {
  const prompt = kept('prompt', '')
  const busy = facts.busy === 'ask'
  const changing = !!(spot.id || spot.draft)
  const send = () => {
    const text = kept('prompt', '').trim()
    if (!text) return set(spot, { note: say('empty_prompt') })
    const args = { prompt: text }
    if (changing && work && !work.error) {
      fold(work)
      const built = sceneOf(work.original, work.files)
      if (built.error) return set(spot, { note: built.error })
      args.scene = built.scene
    }
    const r = code('ask', args)
    set(spot, r.ok ? { asking: true, note: '' } : { note: r.why })
  }
  return (
    <div className={`flex flex-col flex-1 min-w-0 min-h-0 gap-[10px] pt-[${Math.max(16, look.inset)}px] px-[16px] pb-[16px] ${look.c.editor}`}>
      {busy ? <div className={`shrink-0 h-[2px] ${look.ink ? 'bg-black' : 'bg-[#0e70c0]'}`} /> : null}
      <span className={`text-[11px] font-bold ${look.c.sideHead}`}>{changing ? 'ASK AI FOR A CHANGE' : 'ASK AI FOR A NEW SCENE'}</span>
      <span className={`text-[13px] leading-snug ${look.c.dim}`}>
        {changing
          ? 'What should change? The AI changes the scene as it is here, your unsaved edits included, and nothing is saved until you save its draft.'
          : 'What should the new scene show or do? Nothing is installed until you save the draft.'}
      </span>
      <textarea
        className={`flex-1 min-h-0 p-[8px] text-[13px] ${look.c.field}`}
        value={prompt}
        placeholder={changing ? 'Make the text bigger and add the date' : 'A clock with the weather in Brussels'}
        onChange={(e) => frameos.remember('prompt', String(e.target.value).slice(0, 2000))}
      />
      <div className="shrink-0 flex items-center gap-[8px]">
        <Button look={look} label={busy ? 'Asking…' : 'Ask'} primary off={busy} onClick={send} />
        <Button look={look} label="Cancel" off={busy} onClick={() => set(spot, { view: changing ? 'code' : 'list', note: '' })} />
        {busy ? <span className={`text-[12px] ${look.c.dim}`}>The AI is writing the scene and checking that it renders: a minute or two.</span> : null}
      </div>
    </div>
  )
}

// The file showing: the box that scrolls through all of it, its window of
// lines in a field beside their numbers. Where it is scrolled to is kept per
// file, and the box is told so (scrollTop) when another file opens.
function Editor({ look, spot, work, file, area }) {
  const doc = docFor(work, file)
  const lang = kindOf(file).lang
  const n = doc.lines.length
  const at = `${work.key}\u0000${file}`
  const wrap = spot.wrap !== false
  const gutterW = Math.round(look.size * 0.6 * Math.max(3, String(n).length) + 26)
  const textW = Math.max(40, area.width - gutterW - 10) // the scroll bar's room on the right
  let top = scrollsKept()[at] || 0
  if (doc.wrap !== wrap || doc.w !== textW) {
    // Wrap turned on or off, or another width: the same line stays at the top.
    const line = doc.w ? lineAtRow(rowSums(doc, look), Math.max(0, (top - PAD) / ROW)) : -1
    wrapFor(doc, wrap, textW, look)
    if (line >= 0) {
      top = PAD + rowSums(doc, look)[line] * ROW
      scrollsKept()[at] = top
      frameos.remember('scrolls', scrolls)
    }
  }
  const fit = Math.max(3, Math.ceil(area.height / ROW))
  let first = lineAtRow(rowSums(doc, look), Math.max(0, (top - PAD) / ROW))
  slide(work, doc, first, fit)
  const moved = measure(doc, first, look)
  if (moved) {
    // Lines above the screen were taller (or shorter) than guessed: the box
    // scrolls by as much, and what shows stays where it was.
    top = Math.max(0, top + moved * ROW)
    scrollsKept()[at] = top
    frameos.remember('scrolls', scrolls)
  }
  const sums = rowSums(doc, look)
  first = lineAtRow(sums, Math.max(0, (top - PAD) / ROW))
  const numbers = []
  for (let i = doc.a; i < doc.b; i++) {
    // The number by the line's first row, and nothing by the rows it wraps to.
    numbers.push(String(i + 1))
    for (let r = rowsAt(doc, i, look); r > 0; r--) if (i < doc.b - 1 || r > 1) numbers.push(<br />)
  }
  const last = lineAtRow(sums, (top - PAD + area.height) / ROW)
  const info = { lang, from: first, to: Math.min(n, last + 1), lines: n }
  const scrolled = (e) => {
    scrollsKept()[at] = e.scrollTop
    frameos.remember('scrolls', scrolls)
  }
  return {
    info,
    body: (
      <div
        className={`flex flex-col flex-1 min-h-0 overflow-y-auto ${MONO} text-[${look.size}px] ${look.c.editor}`}
        scrollTop={top}
        onScroll={scrolled}
      >
        <div className={`shrink-0 h-[${PAD + sums[doc.a] * ROW}px]`} />
        <div className="shrink-0 flex">
          <div className={`shrink-0 w-[${gutterW}px] pr-[18px] text-right whitespace-nowrap leading-[${ROW}px] ${look.c.gutter}`}>{numbers}</div>
          <textarea
            className={`${wrap ? `shrink-0 w-[${textW}px]` : 'flex-1 min-w-0 whitespace-nowrap overflow-x-auto'} leading-[${ROW}px] ${look.c.editor}`}
            value={doc.lines.slice(doc.a, doc.b).join('\n')}
            onChange={(e) => typed(work, doc, e.value)}
          >
            {colored(doc, lang, look)}
          </textarea>
        </div>
        <div className={`shrink-0 h-[${(sums[n] - sums[doc.b]) * ROW + 3 * ROW}px]`} />
      </div>
    ),
  }
}

// A scene (or the AI's draft) open: the workbench.
function Workbench({ app, look, spot, facts }) {
  const key = spot.draft ? DRAFT : spot.id
  const work = workFor(key)
  const busy = facts.busy
  const back = () => set(spot, { view: 'list', draft: false, note: '' })
  if (work.error) {
    return (
      <div className="flex flex-col flex-1 min-h-0">
        <div className={`flex flex-col flex-1 items-start gap-[12px] pt-[${Math.max(16, look.inset)}px] px-[16px] pb-[16px] text-[13px] ${look.c.editor}`}>
          <span className={look.c.dim}>{work.error}</span>
          <Button look={look} label="Back to the scenes" onClick={back} />
        </div>
      </div>
    )
  }
  const file = work.order.includes(spot.file) ? spot.file : work.order[0]
  const changed = work.changed.length > 0
  const name = spot.draft ? (facts.draft && facts.draft.name) || 'New scene' : work.original.name || spot.id
  const summary = spot.draft && facts.draft ? facts.draft.summary : ''
  const asking = spot.view === 'ask' && facts.ask

  const save = (show) => {
    fold(work)
    const built = sceneOf(work.original, work.files)
    if (built.error) return set(spot, { note: built.error })
    const why = refusalOf(built.scene)
    if (why) return set(spot, { note: say(why) })
    // A scene new to the frame never takes its default from the owner.
    const known = (Array.isArray(app.frame.scenes) ? app.frame.scenes : []).some((s) => s && s.id === built.scene.id)
    if (!known) delete built.scene.default
    const r = code('save', { scene: built.scene, show })
    set(spot, r.ok ? { saving: { id: built.scene.id, show, draft: !!spot.draft }, note: '' } : { note: r.why })
  }
  const discard = () => {
    code('clear')
    dropWork()
    set(spot, { view: spot.id ? 'code' : 'list', draft: false, file: 'scene.json', note: '' })
  }

  // The room the code has: what the bars, the explorer and the AI's words leave.
  const sideW = look.wide ? look.activityW + look.sideW : 0
  const infoH = summary ? 38 : 0
  const area = {
    width: look.width - sideW,
    height: look.height - look.tabH - (look.wide ? 22 : 0) - look.statusH - infoH,
  }
  const editor = asking ? null : Editor({ look, spot, work, file, area })
  const info = editor ? editor.info : null

  const kind = kindOf(file)
  const tab = look.wide ? (
    <div className={`shrink-0 flex items-center gap-[6px] h-[${look.tabH}px] px-[12px] text-[13px] ${look.c.tab}`}>
      <span className={`text-[10px] font-bold ${look.ink ? '' : kind.color}`}>{kind.badge}</span>
      <span className="whitespace-nowrap">{file.slice(file.indexOf('/') + 1)}</span>
      <span className={look.c.dim}>{work.changed.includes(file) ? '•' : ''}</span>
    </div>
  ) : (
    <select
      className={`flex-1 min-w-0 h-[26px] px-[8px] text-[13px] ${look.c.field}`}
      value={file}
      onChange={(e) => set(spot, { file: String(e.target.value) })}
    >
      {work.order.map((f) => (
        <option value={f} className={f === file ? look.c.rowOn : ''}>
          {work.changed.includes(f) ? `${f} •` : f}
        </option>
      ))}
    </select>
  )
  // The tab, then what goes for the whole scene (Ask AI, a draft's Discard,
  // Save). A narrow screen has no activity bar: its way back to the scenes is
  // first.
  const tabBar = asking ? null : (
    <div className={`shrink-0 flex items-center gap-[6px] h-[${look.tabH}px] pr-[${Math.max(8, look.ends)}px] ${look.c.tabs} ${look.wide ? '' : `pl-[${Math.max(8, look.ends)}px]`}`}>
      {look.wide ? null : <Button look={look} label="‹" onClick={back} />}
      {tab}
      <span className="flex-1" />
      {facts.ask ? <Button look={look} label="Ask AI" off={!!busy} onClick={() => set(spot, { view: 'ask', note: '' })} /> : null}
      {spot.draft ? <Button look={look} label="Discard" off={!!busy} onClick={discard} /> : null}
      {facts.save ? <Button look={look} label="Save" primary={changed || spot.draft} off={!!busy || (!changed && !spot.draft)} onClick={() => save(false)} /> : null}
      {facts.save && spot.draft ? <Button look={look} label="Save & show" off={!!busy} onClick={() => save(true)} /> : null}
    </div>
  )
  const crumbs = look.wide ? (
    <div className={`shrink-0 flex items-center h-[22px] px-[14px] text-[12px] whitespace-nowrap overflow-hidden ${look.c.crumbs}`}>
      {[name, ...file.split('/')].join('  ›  ')}
    </div>
  ) : null
  const aiSaid = summary ? (
    <div className={`shrink-0 flex items-center h-[${infoH}px] px-[12px] text-[12px] ${look.c.info}`}>
      <span className="truncate">{`AI: ${summary}`}</span>
    </div>
  ) : null

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="flex flex-1 min-h-0">
        {look.wide ? <ActivityBar look={look} spot={spot} facts={facts} open /> : null}
        {look.wide ? <Explorer look={look} spot={spot} work={work} file={file} title={name} /> : null}
        {asking ? (
          <Ask look={look} spot={spot} facts={facts} work={work} />
        ) : (
          <div className={`flex flex-col flex-1 min-w-0 min-h-0 ${look.c.editor}`}>
            {tabBar}
            {crumbs}
            {aiSaid}
            {editor.body}
          </div>
        )}
      </div>
      <StatusBar
        look={look}
        draft={spot.draft}
        left={[spot.draft ? 'AI draft' : spot.id, ...(changed ? [`${work.changed.length} changed`] : [])]}
        right={info ? codeInfo(spot, info) : [busy === 'ask' ? 'Asking the AI…' : '']}
      />
    </div>
  )
}

// ------------------------------------------------------ a folder, the pages

// Open folder: the frame's storages and their folders, walked into one at a
// time, and the folder showing opened as the work.
function FolderPicker({ app, look, spot, facts }) {
  const stores = storagesOf(app)
  const browse = spot.browse && typeof spot.browse === 'object' ? spot.browse : {}
  const storage = stores.some((s) => s.id === browse.storage) ? browse.storage : stores[0].id
  const path = storage === browse.storage && typeof browse.path === 'string' ? browse.path : ''
  const here = { storage, path }
  const entries = entriesIn(storage, path)
  const folders = entries.filter((e) => e.endsWith('/')).map((e) => e.replace(/\/$/, ''))
  const files = entries.length - folders.length
  const go = (to) => set(spot, { browse: { storage, path: to } })
  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="flex flex-1 min-h-0">
        {look.wide ? <ActivityBar look={look} spot={spot} facts={facts} open={!!(spot.id || spot.draft || spot.folder)} /> : null}
        <div className={`flex flex-col flex-1 min-w-0 min-h-0 gap-[10px] pt-[${Math.max(16, look.inset)}px] px-[16px] pb-[16px] ${look.c.editor}`}>
          <div className="shrink-0 flex items-center gap-[8px]">
            {look.wide ? null : <Button look={look} label="‹" onClick={() => set(spot, { view: spot.folder ? 'code' : 'list', note: '' })} />}
            <span className={`flex-1 text-[11px] font-bold ${look.c.sideHead}`}>OPEN FOLDER</span>
          </div>
          {stores.length > 1 ? (
            <div className="shrink-0 flex gap-[6px]">
              {stores.map((s) => (
                <Button look={look} label={s.name} primary={s.id === storage} onClick={() => set(spot, { browse: { storage: s.id, path: '' } })} />
              ))}
            </div>
          ) : null}
          <div className="shrink-0 flex items-center gap-[8px]">
            <Button look={look} label="Up" off={!path} onClick={() => go(parentOf(path))} />
            <span className="flex-1 min-w-0 truncate text-[13px]">{folderPath(app, here)}</span>
            <Button look={look} label="Open" primary onClick={() => openFolder(spot, here)} />
          </div>
          <div className={`flex flex-col flex-1 min-h-0 overflow-y-auto ${look.c.side}`}>
            {folders.map((f) => (
              <Row look={look} label={baseName(f)} closed icon={<Icon d={FOLDER_ICON} size={14} stroke />} onClick={() => go(f)} />
            ))}
            <span className={`p-[8px] text-[12px] ${look.c.dim}`}>
              {files ? `${files} file${files === 1 ? '' : 's'} in here too.` : folders.length ? '' : 'Nothing in here yet.'}
            </span>
          </div>
        </div>
      </div>
      <StatusBar look={look} left={[folderPath(app, here)]} right={[writable(here) ? '' : 'Read only']} />
    </div>
  )
}

// The name of a new file or folder, typed where it goes.
function Naming({ look, spot, work, open }) {
  const naming = spot.naming
  const dir = naming.dir || ''
  const cancel = () => {
    frameos.remember('naming', '')
    set(spot, { naming: null })
  }
  const done = () => {
    const made = create(work, naming.kind, dir, kept('naming', ''))
    if (made.error) return set(spot, { note: made.error })
    frameos.remember('naming', '')
    const expanded = dir && !open.includes(dir) ? [...open, dir] : open
    set(
      spot,
      naming.kind === 'folder'
        ? { naming: null, expanded: [...expanded, made.rel], at: made.rel, note: '' }
        : { naming: null, expanded, file: made.rel, note: '' },
    )
  }
  return (
    <div className="shrink-0 flex items-center gap-[4px] px-[8px] py-[3px]">
      <input
        className={`flex-1 min-w-0 h-[22px] px-[4px] text-[13px] ${look.c.field}`}
        value={kept('naming', '')}
        placeholder={`${naming.kind === 'folder' ? 'Folder' : 'File'} name${dir ? ' in ' + baseName(dir) : ''}`}
        onChange={(e) => frameos.remember('naming', String(e.target.value).slice(0, 120))}
        onKeyDown={(e) => {
          if (e.key === 'Enter') done()
          else if (e.key === 'Escape') cancel()
        }}
      />
      <Button look={look} label="Add" primary onClick={done} />
      <Button look={look} label="✕" onClick={cancel} />
    </div>
  )
}

// A folder's tree: its folders opened and closed in place, its files opened
// in the editor. New files and folders go into the folder last opened here.
function FolderExplorer({ look, spot, work, file, title, full = false }) {
  const { storage, path } = work.folder
  const open = Array.isArray(spot.expanded) ? spot.expanded.filter((d) => typeof d === 'string') : []
  const rows = folderRows(storage, path, open)
  const into = typeof spot.at === 'string' && (spot.at === '' || open.includes(spot.at)) ? spot.at : ''
  const toggle = (rel) =>
    set(spot, {
      at: rel,
      expanded: open.includes(rel) ? open.filter((d) => d !== rel && !d.startsWith(rel + '/')) : [...open, rel].slice(-40),
    })
  const close = () => {
    fold(work)
    // Unsaved files: said once, and let go on a second close.
    if (work.changed.length && !spot.closing) {
      const n = work.changed.length
      return set(spot, { closing: true, note: `${n} file${n === 1 ? ' is' : 's are'} not saved: Save, or close again to let ${n === 1 ? 'it' : 'them'} go.` })
    }
    closeFolder(spot)
  }
  const action = (d, onClick) => (
    <div className="shrink-0 flex items-center justify-center w-[22px] h-[22px]" onClick={onClick}>
      <Icon d={d} stroke size={16} />
    </div>
  )
  return (
    <div className={`${full ? 'flex-1 min-w-0' : `shrink-0 w-[${look.sideW}px]`} flex flex-col min-h-0 ${look.c.side}`}>
      <SideHead look={look} text="EXPLORER" ends={full ? look.ends : 0} />
      <div className={`shrink-0 flex items-center gap-[2px] h-[22px] pl-[${full ? Math.max(8, look.inset) : 8}px] pr-[${full ? Math.max(4, look.inset) : 4}px] text-[11px] font-bold ${look.c.sideHead}`}>
        <Icon d={OPEN} stroke size={14} />
        <span className="flex-1 min-w-0 truncate pl-[2px]">{String(title).toUpperCase()}</span>
        {writable(work.folder) ? action(NEW_FILE_ICON, () => set(spot, { naming: { kind: 'file', dir: into } })) : null}
        {writable(work.folder) ? action(NEW_FOLDER_ICON, () => set(spot, { naming: { kind: 'folder', dir: into } })) : null}
        {action(REFRESH_ICON, () => {
          forgetLists()
          set(spot, { note: '' })
        })}
        {action(CLOSE_ICON, close)}
      </div>
      {spot.naming ? <Naming look={look} spot={spot} work={work} open={open} /> : null}
      <div className="flex flex-col flex-1 min-h-0 overflow-y-auto">
        {rows.map((row) =>
          row.folder ? (
            <Row look={look} depth={row.depth + 1} label={row.name} chevron={row.open} closed={!row.open} on={row.rel === into && !!into} onClick={() => toggle(row.rel)} />
          ) : (
            <Row
              look={look}
              depth={row.depth + 1}
              on={row.rel === file}
              label={row.name}
              mark={work.changed.includes(row.rel) ? 'M' : ''}
              badge={kindOf(row.rel).badge}
              color={work.changed.includes(row.rel) ? look.c.changed : kindOf(row.rel).color}
              dim={!isTextName(row.rel)}
              onClick={() => set(spot, { file: row.rel, at: parentOf(row.rel), naming: null, note: '' })}
            />
          ),
        )}
        {rows.length ? null : <span className={`p-[12px] text-[13px] ${look.c.dim}`}>This folder is empty.</span>}
        {rows.length >= ROWS_MAX ? <span className={`p-[8px] text-[12px] ${look.c.dim}`}>More than fit here: close a folder.</span> : null}
      </div>
    </div>
  )
}

// A folder open: its tree and the file open, as a scene's are.
function FolderBench({ app, look, spot, facts }) {
  const work = workFor(folderKey(spot.folder))
  const title = folderTitle(app, work.folder)
  const file = typeof spot.file === 'string' ? spot.file : ''
  const problem = file ? loadFile(app, work, file) : ''
  const changed = work.changed.length
  const canWrite = writable(work.folder)
  const status = (right) => (
    <StatusBar
      look={look}
      left={[folderPath(app, work.folder), ...(changed ? [`${changed} changed`] : []), ...(canWrite ? [] : ['Read only'])]}
      right={right}
    />
  )
  // A narrow screen: the tree is the page until a file opens.
  if (!look.wide && !file) {
    return (
      <div className="flex flex-col flex-1 min-h-0">
        <div className="flex flex-1 min-h-0">
          <FolderExplorer look={look} spot={spot} work={work} file={file} title={title} full />
        </div>
        {status([])}
      </div>
    )
  }
  const sideW = look.wide ? look.activityW + look.sideW : 0
  const area = { width: look.width - sideW, height: look.height - look.tabH - (look.wide ? 22 : 0) - look.statusH }
  const editor = file && !problem ? Editor({ look, spot, work, file, area }) : null
  const kind = kindOf(file)
  const tabBar = (
    <div className={`shrink-0 flex items-center gap-[6px] h-[${look.tabH}px] pr-[${Math.max(8, look.ends)}px] ${look.c.tabs} ${look.wide ? '' : `pl-[${Math.max(8, look.ends)}px]`}`}>
      {look.wide ? null : <Button look={look} label="‹" onClick={() => set(spot, { file: '', note: '' })} />}
      {file ? (
        <div className={`shrink-0 flex items-center gap-[6px] h-[${look.tabH}px] px-[12px] text-[13px] ${look.c.tab}`}>
          <span className={`text-[10px] font-bold ${look.ink ? '' : kind.color}`}>{kind.badge}</span>
          <span className="whitespace-nowrap">{baseName(file)}</span>
          <span className={look.c.dim}>{work.changed.includes(file) ? '•' : ''}</span>
        </div>
      ) : null}
      <span className="flex-1" />
      {canWrite ? (
        <Button look={look} label="Save" primary={changed > 0} off={!changed} onClick={() => set(spot, { closing: false, note: saveFolder(work) })} />
      ) : null}
    </div>
  )
  const crumbs =
    look.wide && file ? (
      <div className={`shrink-0 flex items-center h-[22px] px-[14px] text-[12px] whitespace-nowrap overflow-hidden ${look.c.crumbs}`}>
        {[title, ...file.split('/')].join('  ›  ')}
      </div>
    ) : null
  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="flex flex-1 min-h-0">
        {look.wide ? <ActivityBar look={look} spot={spot} facts={facts} open /> : null}
        {look.wide ? <FolderExplorer look={look} spot={spot} work={work} file={file} title={title} /> : null}
        <div className={`flex flex-col flex-1 min-w-0 min-h-0 ${look.c.editor}`}>
          {tabBar}
          {crumbs}
          {editor ? (
            editor.body
          ) : (
            <div className={`flex flex-col flex-1 gap-[8px] p-[16px] text-[13px] ${look.c.editor}`}>
              <span className={look.c.dim}>{problem || 'Pick a file in the explorer to read it and change it.'}</span>
            </div>
          )}
        </div>
      </div>
      {status(editor ? codeInfo(spot, editor.info) : [])}
    </div>
  )
}

// The status bar's right side over a file: the lines showing, Wrap, the language.
function codeInfo(spot, info) {
  return [
    `Ln ${info.from + 1}–${info.to} of ${info.lines}`,
    // Wrap (VS Code's Alt+Z): long lines on rows of their own, or one row that scrolls sideways.
    <span className="shrink-0 whitespace-nowrap" onClick={() => set(spot, { wrap: spot.wrap === false })}>
      {spot.wrap === false ? 'No wrap' : 'Wrap'}
    </span>,
    info.lang,
  ]
}

// What came back since the last render: an answer from the AI, a save done.
function collect(spot, facts) {
  if (facts.busy) return
  if (spot.asking) {
    spot.asking = false
    if (facts.error) spot.note = say(facts.error)
    else if (facts.done === 'ask' && facts.draft) {
      dropWork()
      frameos.remember('prompt', '')
      set(spot, { view: 'code', draft: true, folder: null, file: 'scene.json', note: '' })
    }
  }
  if (spot.saving) {
    const saving = spot.saving
    spot.saving = null
    if (facts.error) spot.note = say(facts.error)
    else if (facts.done === 'save') {
      spot.note = saving.show ? 'Saved. The frame shows it once it arrives.' : 'Saved. The frame gets it with its next push.'
      if (saving.draft) {
        code('clear')
        set(spot, { draft: false, id: saving.id })
      }
      // Read again from what the frame holds, once the push lands.
      dropWork(true)
    }
  }
}

function getInRoom(app, context) {
  const look = lookOf(app, context)
  const spot = readSpot(app)
  opened(app, spot)
  const read = code('read')
  // Without the frame page there are no scenes to read: the folders still
  // open (they are the asset calls'), and the page says why the scenes do not.
  const facts =
    read.ok && read.value
      ? read.value
      : {
          none: read.ok
            ? look.wide || look.height >= 360
              ? "The scenes need the frame's settings on its screen, and this frame has them off (or no host to read scenes from)."
              : "The scenes need the frame's settings on its screen, which are off."
            : read.why,
          busy: '',
          ask: false,
          save: false,
        }
  if (!facts.none) {
    collect(spot, facts)
    if (facts.previewOnly && !spot.previewNoted) {
      spot.previewNoted = true
      spot.note = 'In the preview the code is read only: saving and the AI are on a frame.'
    }
  }
  const open = !facts.none && (spot.id || spot.draft)
  const asking = spot.view === 'ask' && facts.ask && !spot.folder
  let page
  if (spot.view === 'folders') page = <FolderPicker app={app} look={look} spot={spot} facts={facts} />
  else if (spot.folder && spot.view === 'code') page = <FolderBench app={app} look={look} spot={spot} facts={facts} />
  else if (open && (spot.view === 'code' || asking)) page = <Workbench app={app} look={look} spot={spot} facts={facts} />
  else page = <Home app={app} look={look} spot={spot} facts={facts} asking={asking} />
  saveSpot(spot)
  return (
    <div className={`relative flex flex-col w-full h-full text-[${look.size}px] ${look.c.editor}`}>
      {page}
      <Toast look={look} spot={spot} />
    </div>
  )
}

// A round panel (app.frame.round) shows only the circle inside its square.
// Drawn on the whole panel, the app lays out in the square inside that circle
// and is drawn there; in a window or a layout's hole its room is its own.
function roundRoom(app, context) {
  if (app.frame.round !== true) return null
  const turned = (app.frame.rotate || 0) % 180 !== 0
  const panelWidth = (turned ? app.frame.height : app.frame.width) || 0
  const panelHeight = (turned ? app.frame.width : app.frame.height) || 0
  if (context && context.imageWidth && (Math.abs(context.imageWidth - panelWidth) > 2 || Math.abs(context.imageHeight - panelHeight) > 2)) {
    return null
  }
  const side = Math.floor((Math.min(panelWidth, panelHeight) / 2 - 12) * Math.SQRT2)
  return {
    width: panelWidth,
    height: panelHeight,
    side,
    x: Math.floor((panelWidth - side) / 2),
    y: Math.floor((panelHeight - side) / 2),
  }
}

// What get() built, every length in it Z times as long: the [Npx] of its
// classes, an <svg>'s width and height, and a box's scroll (its onScroll told
// it in the lengths the page was built in).
const LENGTH = /\[(-?\d+(?:\.\d+)?)px\]/g
function zoomTree(node, z) {
  if (Array.isArray(node)) return node.map((child) => zoomTree(child, z))
  if (!node || typeof node !== 'object' || !node.props) return node
  const props = {}
  for (const name in node.props) {
    const value = node.props[name]
    if (name === 'children') props.children = zoomTree(value, z)
    else if (name === 'className' && typeof value === 'string') props.className = value.replace(LENGTH, (_, n) => `[${Math.round(Number(n) * z)}px]`)
    else if ((name === 'width' || name === 'height') && node.type === 'svg' && typeof value === 'number') props[name] = value * z
    else if ((name === 'scrollTop' || name === 'scrollLeft') && typeof value === 'number') props[name] = Math.round(value * z)
    else if (name === 'onScroll' && typeof value === 'function') {
      props.onScroll = (e) => value({ ...e, scrollTop: (e.scrollTop || 0) / z, scrollLeft: (e.scrollLeft || 0) / z })
    } else props[name] = value
  }
  return { ...node, props }
}

export function get(app, context) {
  const built = getInRoom(app, context)
  const ui = Z !== 1 ? zoomTree(built, Z) : built
  const room = roundRoom(app, context)
  if (!room || !ui || typeof ui !== 'object') return ui
  return (
    <div className={`relative w-[${room.width}px] h-[${room.height}px]`}>
      <div className={`absolute left-[${room.x}px] top-[${room.y}px] w-[${room.side}px] h-[${room.side}px]`}>{ui}</div>
    </div>
  )
}

// The frame's Back (a Back key, two keys held together, a swipe in from the
// left: docs/buttons.md) goes to the page before, as the page's own ‹ does: a
// new file's or folder's name is let go, Open folder goes up a folder and
// then back to where it was opened from, the AI's request back to the code,
// a file of a folder back to its tree on a narrow screen, and a scene's code
// back to the scenes. A folder's tree stays (its Close asks about unsaved
// files); there, and on the scenes, it is the frame's.
export function onEvent(app, context) {
  if (context.event !== 'back') return false
  const spot = readSpot(app)
  if (spot.naming) {
    frameos.remember('naming', '')
    set(spot, { naming: null })
  } else if (spot.view === 'folders') {
    const browse = spot.browse && typeof spot.browse === 'object' ? spot.browse : null
    if (browse && typeof browse.path === 'string' && browse.path) set(spot, { browse: { storage: browse.storage, path: parentOf(browse.path) } })
    else set(spot, { view: spot.folder ? 'code' : 'list', note: '' })
  } else if (spot.view === 'ask') {
    set(spot, { view: spot.folder || spot.id || spot.draft ? 'code' : 'list', note: '' })
  } else if (spot.view === 'code' && spot.folder) {
    if (wideShown || !spot.file) return false
    set(spot, { file: '', note: '' })
  } else if (spot.view === 'code' && (spot.id || spot.draft)) {
    set(spot, { view: 'list', note: '' })
  } else {
    return false
  }
  return true
}
