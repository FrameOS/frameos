// A quiet page to write on, and the files it writes: plain Markdown or text
// in the frame's own assets folder (a folder of its own, "Writing" unless the
// scene says another), read and written with the asset calls.
//
// The page is one field of the text's lines that show, and a thin line under
// it: the file's name, its words, whether it is saved. A tap on the text (or
// a keyboard's Tab) puts the caret there; the keyboard on the screen comes up
// on a frame with none of its own. Markdown is set as it reads: headings
// larger, quotes in italic, emphasis bold or italic, the marks quieter, and
// the file stays the text that was typed.
//
// Nothing typed is lost: every key is remembered (frameos.remember), and the
// file is written once the typing pauses, every half minute while it goes on,
// when another file opens, and when the frame leaves the scene. Long files
// are a few screens at a time in the field (doc.ts), so a key costs the same
// at the end of a novel's chapter as on an empty page.
//
// Where it is (the file open, the files opened lately, where each was left)
// is the private `spot` field, kept on disk. A file another scene hands over
// (the Files app, through settings.opens) comes in the public field `file`,
// "<storage>:<path>".
import {
  type Doc,
  type Type,
  newDoc,
  textOf,
  setType,
  windowFor,
  setWindow,
  covers,
  measure,
  windowText,
  typed,
  undoStep,
  append,
  caretY,
  sumsOf,
  lineAt,
  runsAt,
} from './doc'
import {
  type Ref,
  baseName,
  isMarkdown,
  isProse,
  titleOf,
  keyOf,
  sameRef,
  writable,
  joinPath,
  folderOf,
  nameProblem,
  fileName,
  filesIn,
  forgetList,
  freshPath,
  readText,
  writeText,
  removeFile,
  renameFile,
} from './files'

// ----------------------------------------------------------------- the look

const PAPER = {
  page: 'bg-[#fbfaf7] text-[#24221e]',
  text: 'text-[#24221e]',
  muted: 'text-[#8a857b]',
  mark: 'text-[#aaa496]',
  code: 'text-[#6d5a3a]',
  line: 'border-[#e4dfd3]',
  button: 'text-[#57534b] active:bg-[#ebe6db]',
  chip: 'bg-[#efebe2] text-[#3d3a34] active:bg-[#e2ddd1]',
  chipOn: 'bg-[#2f2c27] text-[#fbfaf7]',
  primary: 'bg-[#2f2c27] text-[#fbfaf7] active:bg-[#45413a]',
  danger: 'bg-[#9c3b2c] text-white active:bg-[#7f2f23]',
  row: 'active:bg-[#f0ece3]',
  rowOn: 'bg-[#f0ebe0]',
  field: 'bg-white text-[#24221e] border border-[#cfc8b9] focus:border-[#2f2c27]',
  note: 'bg-[#f3efe6] text-[#3d3a34]',
}
const NIGHT = {
  page: 'bg-[#1d1c1a] text-[#e6e1d6]',
  text: 'text-[#e6e1d6]',
  muted: 'text-[#8f8a80]',
  mark: 'text-[#6b675f]',
  code: 'text-[#c8b48e]',
  line: 'border-[#34322e]',
  button: 'text-[#b9b4a9] active:bg-[#2c2a27]',
  chip: 'bg-[#2a2926] text-[#d8d3c8] active:bg-[#34322e]',
  chipOn: 'bg-[#e6e1d6] text-[#1d1c1a]',
  primary: 'bg-[#e6e1d6] text-[#1d1c1a] active:bg-[#cfcabf]',
  danger: 'bg-[#b5503f] text-white active:bg-[#9c3b2c]',
  row: 'active:bg-[#2a2926]',
  rowOn: 'bg-[#2a2926]',
  field: 'bg-[#2a2926] text-[#e6e1d6] border border-[#4a4741] focus:border-[#e6e1d6]',
  note: 'bg-[#2a2926] text-[#d8d3c8]',
}
// E-paper and grey panels: black on white, nothing faint (a grey dithers into
// a stipple there), so marks and quiet text are black as well.
const INK = {
  page: 'bg-white text-black',
  text: 'text-black',
  muted: 'text-black',
  mark: 'text-black',
  code: 'text-black',
  line: 'border-black',
  button: 'text-black',
  chip: 'bg-white text-black border-2 border-black',
  chipOn: 'bg-black text-white border-2 border-black',
  primary: 'bg-black text-white',
  danger: 'bg-black text-white',
  row: '',
  rowOn: 'bg-black text-white',
  field: 'bg-white text-black border-2 border-black',
  note: 'bg-white text-black border-2 border-black',
}
const INK_NIGHT = {
  ...INK,
  page: 'bg-black text-white',
  text: 'text-white',
  muted: 'text-white',
  mark: 'text-white',
  code: 'text-white',
  line: 'border-white',
  button: 'text-white',
  chip: 'bg-black text-white border-2 border-white',
  chipOn: 'bg-white text-black border-2 border-white',
  primary: 'bg-white text-black',
  danger: 'bg-white text-black',
  rowOn: 'bg-white text-black',
  field: 'bg-black text-white border-2 border-white',
  note: 'bg-black text-white border-2 border-white',
}

const on = (v: unknown) => v === true || String(v) === 'true'

// The typeface the page is set in: the frame's own face, or the first serif
// or monospaced family of the frame's fonts folder (a Pi has several; an
// ESP32 those on its card). Read once.
const SERIFS = [['lora', 'Lora'], ['ptserif', 'PT Serif'], ['literata', 'Literata'], ['merriweather', 'Merriweather'],
  ['sourceserif', 'Source Serif'], ['notoserif', 'Noto Serif'], ['liberationserif', 'Liberation Serif'], ['cormorantgaramond', 'Cormorant Garamond']]
const MONOS = [['jetbrainsmono', 'JetBrains Mono'], ['cascadiamono', 'Cascadia Mono'], ['robotomono', 'Roboto Mono'],
  ['ibmplexmono', 'IBM Plex Mono'], ['liberationmono', 'Liberation Mono']]
let fonts: string[] | null = null
function familyOf(choice: string): string {
  if (choice !== 'serif' && choice !== 'mono') return ''
  if (!fonts) {
    try {
      fonts = (frameos.listAssets('fonts', { shallow: true }) || []).map((p) => baseName(p).toLowerCase().replace(/[^a-z]/g, ''))
    } catch (e) {
      fonts = []
    }
  }
  for (const [file, family] of choice === 'serif' ? SERIFS : MONOS) {
    if (fonts.some((f) => f.startsWith(file))) return family
  }
  return ''
}
const familyClass = (family: string) => (family ? `font-[${family.replace(/ /g, '_')}]` : '')

const SIZES = { small: 16, medium: 19, large: 23 }

function lookOf(app, context, ui) {
  const W = Math.max(120, context?.imageWidth ?? app.frame.width)
  const H = Math.max(120, context?.imageHeight ?? app.frame.height)
  const ink = app.frame.paper === true || app.frame.color === false
  const choice = String(app.state.look || 'auto')
  const c = ink ? (choice === 'night' ? INK_NIGHT : INK) : choice === 'night' ? NIGHT : choice === 'high' ? INK : PAPER
  // A small screen (a watch, a 4.2" e-paper) gets smaller type and margins.
  const small = Math.min(W, H) < 360
  const sizeName = String(app.state.textSize || 'medium')
  const size = (SIZES[sizeName] || SIZES.medium) - (small ? 3 : 0)
  const lead = Math.round(size * 1.6)
  const typeface = String(app.state.typeface || 'sans')
  const family = familyOf(typeface)
  const font = familyClass(family)
  const style = (px: number, bold: boolean, leadPx: number, more = '') => ({
    cls: `${font}${bold ? ' font-bold' : ''} text-[${px}px] leading-[${leadPx}px]${more}`.trim(),
    size: px,
    lead: leadPx,
  })
  const margin = W >= 700 ? 56 : W >= 420 ? 32 : 14
  // About seventy characters a line, or the width there is.
  const width = Math.max(100, Math.min(W - 2 * margin, Math.round(size * 34)))
  const statusH = small ? 28 : 32
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the bars' ends in. On a small
  // screen (a watch), where that leaves a bar too little room, its row sits
  // `lift` off the edge instead, its ends in by half that.
  const corner = context?.cornerRadius || 0
  const lift = small && corner > 0 ? Math.ceil(corner * 0.35) : 0
  const ends = lift ? Math.ceil(lift / 2) : Math.ceil(corner * 0.6)
  const focus = on(app.state.focusMode)
  const typewriter = on(app.state.typewriter)
  const optionsH = ui.options ? optionsHeight(W, small) : 0
  const boxH = Math.max(lead * 3, H - (focus && !ui.options ? 0 : statusH + lift) - optionsH)
  const h1 = Math.round(size * 1.55)
  const h2 = Math.round(size * 1.3)
  const h3 = Math.round(size * 1.12)
  const type: Type = {
    body: style(size, false, lead),
    quote: style(size, false, lead, ' italic'),
    h1: style(h1, true, Math.round(h1 * 1.3)),
    h2: style(h2, true, Math.round(h2 * 1.35)),
    h3: style(h3, true, Math.round(h3 * 1.45)),
    width,
    key: '',
  }
  type.key = `${width}|${type.body.cls}`
  // Typewriter: the caret's row a little above the middle, where the
  // keyboard on the screen never covers it; the text can scroll that far at
  // both ends.
  const anchor = Math.round(boxH * 0.36)
  const padTop = typewriter ? anchor : Math.max(small ? 12 : 32, Math.ceil(corner * 0.35))
  const padBottom = typewriter ? Math.max(lead, boxH - anchor - lead) : Math.round(boxH * 0.45)
  return {
    c, ink, W, H, small, size, lead, family, typeface, sizeName, type, margin, width, statusH, corner, lift, ends, focus, typewriter,
    boxH, anchor, padTop, padBottom, compact: W < 440, dark: choice === 'night',
  }
}
// About how tall the options are, for what the page has left (their own
// height is their content's).
const optionsHeight = (W: number, small: boolean) => (small ? 196 : W < 560 ? 272 : 240)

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
let spotSaved = ''
const saveSpot = (spot) => {
  const text = JSON.stringify(spot)
  if (text !== spotSaved) {
    spotSaved = text
    frameos.setState('spot', spot)
  }
}
const refOf = (v): Ref | null =>
  v && typeof v === 'object' && typeof v.path === 'string' && v.path ? { storage: String(v.storage || 'assets'), path: v.path } : null

// The files opened lately, newest first, with when.
function noteRecent(spot, ref: Ref, edited: boolean) {
  const now = Date.now()
  const was = (Array.isArray(spot.recent) ? spot.recent : []).filter((r) => refOf(r) && !sameRef(refOf(r), ref))
  const had = (Array.isArray(spot.recent) ? spot.recent : []).find((r) => refOf(r) && sameRef(refOf(r), ref))
  // An edit moves its time on at most every few minutes: the spot is
  // written to disk.
  if (had && edited && had.edited && now - (had.at || 0) < 5 * 60 * 1000 && spot.recent[0] === had) return
  spot.recent = [{ storage: ref.storage, path: ref.path, at: now, edited: edited || !!(had && had.edited) }, ...was].slice(0, 12)
}
function forgetRecent(spot, ref: Ref) {
  spot.recent = (Array.isArray(spot.recent) ? spot.recent : []).filter((r) => refOf(r) && !sameRef(refOf(r), ref))
  if (spot.places) delete spot.places[keyOf(ref)]
}

// ------------------------------------------------------------- the text open

// The text open, and what the page shows of it besides: kept here, and what
// cannot be read again (what was typed since the last save) is remembered.
let current: (Doc & { ref: Ref | null; openedAt: number; dirtySince: number; failedAt: number; error: string }) | null = null
// What the page and the file list show for a moment: a note, a menu, a name
// being typed, a file asking to be deleted, the options.
let ui = { options: false, menu: '', renaming: '', name: '', asking: '', note: '', blind: 0 }
let uiRead = false
const keepUi = () => frameos.remember('ui', ui)
function readUi() {
  if (uiRead) return
  uiRead = true
  const kept = frameos.recall('ui')
  if (kept && typeof kept === 'object') ui = { ...ui, ...kept }
}
const say = (note: string) => {
  ui.note = note
  keepUi()
}

const embeddedOf = (app) => app.frame.embedded === true

function load(app, spot, ref: Ref | null) {
  let text = ''
  let error = ''
  if (ref) {
    const read = readText(ref, embeddedOf(app))
    if (read.error) error = read.error
    else text = read.text || ''
  }
  // Typed before the frame let the app go, and not saved: put back.
  const key = keyOf(ref)
  const unsaved = frameos.recall('unsaved')
  if (unsaved && unsaved.key === key && typeof unsaved.text === 'string') text = unsaved.text
  const doc = Object.assign(newDoc(key, text, !ref || isMarkdown(ref.path)), { ref, openedAt: Date.now(), dirtySince: 0, failedAt: 0, error })
  const typing = frameos.recall('typing')
  if (typing && typing.key === key && typeof typing.value === 'string' && typing.a >= 0 && typing.a <= doc.lines.length) {
    const lines = doc.lines.slice()
    lines.splice(typing.a, Math.max(0, typing.span | 0), ...typing.value.split('\n'))
    Object.assign(doc, newDoc(key, lines.join('\n'), doc.md), { ref, error })
    doc.dirty = true
    doc.dirtySince = doc.editedAt = Date.now() - 60 * 1000
  } else if (unsaved && unsaved.key === key) {
    doc.dirty = true
    doc.dirtySince = doc.editedAt = Date.now() - 60 * 1000
  }
  // Where it was left: that line at the top.
  const place = spot.places && spot.places[key]
  doc.startLine = typeof place === 'number' && place > 0 ? Math.min(place, doc.lines.length - 1) : 0
  return doc
}

function docFor(app, spot) {
  const ref = refOf(spot.open)
  if (!current || current.key !== keyOf(ref)) {
    current = load(app, spot, ref)
    // A file that could not be read (gone, too big, a card not there) is
    // never written over: a new page instead, and why.
    if (ref && current.error && !current.dirty) {
      say(current.error)
      spot.open = null
      current = load(app, spot, null)
    }
  }
  return current
}

// What is written, written: to its file, or for a page that has none yet a
// new one in the folder; a file of another storage (read only to an app) is
// written as a copy in the folder. False when it could not be.
function save(app, spot): boolean {
  const doc = current
  if (!doc || !doc.dirty) return true
  const folder = folderOf(app.state.folder)
  let ref = doc.ref
  const text = textOf(doc)
  if (!ref) {
    if (!text.trim()) return true // nothing written yet: no file for it
    ref = { storage: 'assets', path: freshPath(folder, filesIn(folder)) }
  } else if (!writable(ref)) {
    const name = baseName(ref.path)
    const taken = filesIn(folder).map((p) => baseName(p).toLowerCase())
    let path = joinPath(folder, name)
    for (let n = 2; taken.includes(baseName(path).toLowerCase()) && n < 100; n++) path = joinPath(folder, name.replace(/(\.[^.]+)?$/, ` ${n}$1`))
    ref = { storage: 'assets', path }
  }
  const now = Date.now()
  if (!writeText(ref.path, text)) {
    doc.failedAt = now
    doc.error = 'Not saved: the file could not be written.'
    // Kept in memory instead, whole: the base the next keys are kept against.
    frameos.remember('unsaved', { key: doc.key, text })
    frameos.remember('typing', null)
    doc.span = doc.b - doc.a
    return false
  }
  doc.dirty = false
  doc.dirtySince = 0
  doc.failedAt = 0
  doc.error = ''
  doc.savedAt = now
  doc.span = doc.b - doc.a
  frameos.remember('typing', null)
  frameos.remember('unsaved', null)
  if (!sameRef(ref, doc.ref)) {
    if (doc.ref) say(`Saved as a copy in ${folder}: the frame writes to its assets folder alone.`)
    forgetList()
    doc.ref = ref
    doc.key = keyOf(ref)
    spot.open = { storage: ref.storage, path: ref.path }
  }
  noteRecent(spot, ref, true)
  saveSpot(spot)
  return true
}

// Where the text open was left (its top line), kept with the spot.
function notePlace(spot) {
  const doc = current
  if (!doc || !doc.key || !doc.sums) return
  const line = doc.caret ? doc.caret.line : lineAt(doc.sums, Math.max(0, doc.top - (doc.padTop || 0)))
  spot.places = spot.places && typeof spot.places === 'object' ? spot.places : {}
  if (line > 0) spot.places[doc.key] = line
  else delete spot.places[doc.key]
  const keys = Object.keys(spot.places)
  if (keys.length > 20) delete spot.places[keys[0]]
}

// Leaving the text open (another file, the list, the frame's next scene):
// saved, and where it was kept.
function leave(app, spot) {
  save(app, spot)
  notePlace(spot)
  saveSpot(spot)
}

function openRef(app, spot, ref: Ref | null) {
  const blank = current && !current.ref && !textOf(current).trim()
  if (current && (ref ? sameRef(current.ref, ref) : blank)) {
    spot.view = 'page'
    saveSpot(spot)
    return
  }
  leave(app, spot)
  if (ref) {
    const read = readText(ref, embeddedOf(app))
    if (read.error) {
      say(read.error)
      if (read.error.includes('could not be read')) forgetRecent(spot, ref)
      saveSpot(spot)
      return
    }
    noteRecent(spot, ref, false)
  }
  frameos.remember('typing', null)
  frameos.remember('unsaved', null)
  spot.open = ref ? { storage: ref.storage, path: ref.path } : null
  spot.view = 'page'
  current = null
  ui = { ...ui, options: false, menu: '', renaming: '', asking: '', note: '', blind: 0 }
  keepUi()
  saveSpot(spot)
}

// A file another scene handed over (the Files app): opened.
function opened(app, spot) {
  const file = app.state.file
  if (typeof file !== 'string' || !file) return
  frameos.setState('file', '')
  const at = file.indexOf(':')
  const named = at > 0 && ['assets', 'internal'].includes(file.slice(0, at))
  const ref = { storage: named ? file.slice(0, at) : 'assets', path: named ? file.slice(at + 1) : file }
  if (isProse(ref.path)) openRef(app, spot, ref)
  else say(`${baseName(ref.path)} is not a text file this scene opens.`)
}

// The field changed under a key: when, so a key heard after it (onEvent) is
// known to have been typed into the field.
let fieldChangedAt = 0
const keepTyping = (doc: Doc) =>
  frameos.remember('typing', { key: doc.key, a: doc.a, span: doc.span, value: windowText(doc) })

function edited(doc) {
  if (!doc.dirtySince) doc.dirtySince = doc.editedAt
}

// --------------------------------------------------------------- the page

const ICONS = {
  files: 'M4 6h16M4 12h16M4 18h10',
  undo: 'M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  redo: 'M15 14l5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  plus: 'M12 5v14M5 12h14',
  back: 'M15 18l-6-6 6-6',
}
const Icon = ({ d, size = 18, width = 2 }) => (
  <svg viewBox="0 0 24 24" className={`shrink-0 w-[${size}px] h-[${size}px]`}>
    <path d={d} fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

// The field's text with its Markdown set: each line's runs as spans, plain
// lines as text, the same nodes render after render until the window changes.
function shown(doc: Doc, look) {
  if (!doc.md) return null
  const key = `${look.type.key}|${look.ink}|${look.c.mark}`
  if (doc.shown && doc.shown.ver === doc.ver && doc.shown.key === key) return doc.shown.nodes
  const t = look.type
  const nodes = []
  let plain = ''
  for (let i = doc.a; i < doc.b; i++) {
    const runs = runsAt(doc, i)
    const line = doc.lines[i]
    const kind = runs.length && runs[0].k === 'm' ? line[0] : ''
    const head = kind === '#' ? (line.startsWith('###') ? t.h3 : line.startsWith('##') ? t.h2 : t.h1) : null
    const quote = kind === '>'
    if (runs.length <= 1 && (!runs.length || runs[0].k === 'p') && !head) {
      plain += line
    } else {
      if (plain) nodes.push(plain)
      plain = ''
      for (const run of runs) {
        const base = head ? head.cls : quote ? t.quote.cls : ''
        const cls =
          run.k === 'm' ? `${base} ${look.c.mark}` : run.k === 'b' ? `${base} font-bold` : run.k === 'i' ? `${base} italic` : run.k === 'c' ? `${base} ${look.c.code}` : base
        nodes.push(cls.trim() ? <span className={cls.trim()}>{run.t}</span> : run.t)
      }
    }
    if (i < doc.b - 1) plain += '\n'
  }
  if (plain) nodes.push(plain)
  doc.shown = { ver: doc.ver, key, nodes }
  return nodes
}

// The keyboard on the screen: as tall as the runtime makes it (ui/keyboard.nim
// keyboardHeight) on a UI this tall.
const keyboardHeight = (H: number) => {
  const row = Math.max(28, Math.min(60, Math.floor((H * 95) / 1000)))
  return Math.min(4 * row + 3 * Math.max(Math.floor(row / 8), 3) + 2 * Math.max(Math.floor(row / 6), 4), Math.floor(H / 2))
}
// Whether the last edit came from the keyboard on the screen: the frame's own
// keys (a keyboard's) are heard as keyDown and textInput too, its keys not.
let keyAt = 0
const onScreenKeys = (doc) => doc.changedAt > 0 && Math.abs(doc.changedAt - keyAt) > 500

// Where the window is and where the box is scrolled to, for what the page
// shows now: the window moved where the box went (the text saved first if it
// was typed into, so what is remembered of the field stays true), its lines
// measured, and the box following the caret after an edit (typewriter: its
// row stays put; else a page on once it nears the bottom, so e-paper redraws
// the text every half screen, not every line).
function place(app, spot, doc, look) {
  const t = look.type
  doc.padTop = look.padTop
  const textTop = (top: number) => Math.max(0, top - look.padTop)
  if (doc.startLine !== undefined) {
    // Opened: the line it was left at on top.
    doc.typeKey = ''
    setType(doc, t, 0)
    doc.top = doc.startLine > 0 ? look.padTop + sumsOf(doc, t)[doc.startLine] : 0
    delete doc.startLine
  } else if (doc.typeKey !== t.key) {
    // Another size, typeface or width: the same line stays at the top.
    const was = textTop(doc.top)
    doc.top = Math.max(0, doc.top + setType(doc, t, was) - was)
  }
  for (let round = 0; round < 3; round++) {
    const [a, b] = windowFor(doc, textTop(doc.top), look.boxH, t)
    if (a !== doc.a || b !== doc.b) {
      if (doc.dirty && doc.a < doc.b) save(app, spot)
      setWindow(doc, a, b)
    }
    const first = lineAt(sumsOf(doc, t), textTop(doc.top))
    const moved = measure(doc, t, first)
    if (moved) doc.top = Math.max(0, doc.top + moved)
    if (!doc.follow || !doc.caret) break
    doc.follow = false
    // What shows of the box: less the keyboard on the screen while it types
    // (keys that came with no key event of the frame's are its keys).
    const shows = onScreenKeys(doc) ? Math.max(t.body.lead * 3, look.boxH - keyboardHeight(look.H)) : look.boxH
    const anchor = Math.min(look.anchor, Math.round(shows * 0.45))
    const y = look.padTop + caretY(doc, t)
    const row = t.body.lead
    if (look.typewriter) doc.top = Math.max(0, y - anchor)
    else if (y + 2 * row > doc.top + shows) doc.top = Math.max(0, y - Math.round(shows * 0.4))
    else if (y < doc.top) doc.top = Math.max(0, y - Math.round(shows * 0.3))
    else break
  }
}

const thousands = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
const wordsLabel = (n: number) => `${thousands(n)} ${n === 1 ? 'word' : 'words'}`

function saveState(doc) {
  if (doc.error && doc.dirty) return 'Not saved'
  if (!doc.ref && !doc.dirty) return 'New'
  if (doc.dirty) return 'Edited'
  return writable(doc.ref) ? 'Saved' : 'Read only'
}

function Status({ app, spot, doc, look }) {
  const c = look.c
  const title = doc.ref ? titleOf(doc.ref.path) : 'Untitled'
  const hit = `h-[${look.statusH}px] px-[8px] flex items-center`
  return (
    <div look="bar" className={`shrink-0 flex items-center gap-[2px] h-[${look.statusH + look.lift}px] pb-[${look.lift}px] pl-[${Math.max(look.small ? 4 : 10, look.ends)}px] pr-[${Math.max(look.small ? 2 : 6, look.ends)}px] border-t ${c.line} ${c.page} text-[13px]`}>
      <div className={`flex-1 min-w-0 ${hit} gap-[6px] ${c.button}`} onClick={() => showFiles(app, spot)}>
        <Icon d={ICONS.files} size={16} />
        <span className="min-w-0 truncate">{title}</span>
      </div>
      <span look="muted" className={`shrink-0 px-[6px] ${c.muted}`}>{wordsLabel(doc.total)}</span>
      <span look="muted" className={`shrink-0 px-[6px] ${doc.error && doc.dirty ? 'font-bold' : ''} ${c.muted}`}>
        {look.compact ? (doc.dirty ? '•' : '') : saveState(doc)}
      </span>
      {doc.undo.length ? (
        <div look="button" className={`shrink-0 ${hit} ${c.button}`} onClick={() => undo(app, spot, true)}>
          <Icon d={ICONS.undo} size={17} />
        </div>
      ) : null}
      {doc.redo.length ? (
        <div look="button" className={`shrink-0 ${hit} ${c.button}`} onClick={() => undo(app, spot, false)}>
          <Icon d={ICONS.redo} size={17} />
        </div>
      ) : null}
      <div look={ui.options ? 'selected' : 'button'} className={`shrink-0 ${hit} font-bold rounded-[4px] ${ui.options ? c.chipOn : c.button}`}
        onClick={() => {
          ui.options = !ui.options
          keepUi()
        }}>
        Aa
      </div>
    </div>
  )
}

// A row of choices in the options.
function Choice({ look, label, value, options, onPick }) {
  const c = look.c
  return (
    <div className="flex flex-wrap items-center gap-[6px]">
      <span className={`shrink-0 ${look.W < 360 ? 'w-[60px] text-[12px]' : look.compact ? 'w-[84px] text-[13px]' : 'w-[96px] text-[13px]'} whitespace-nowrap ${c.muted}`}>{label}</span>
      {options.map(([v, text]) => (
        <div look={v === value ? 'selected' : 'button'} className={`h-[30px] ${look.W < 360 ? 'px-[6px] text-[12px]' : 'px-[10px] text-[14px]'} flex items-center rounded-[6px] ${v === value ? c.chipOn : c.chip}`}
          onClick={() => onPick(v)}>
          {text}
        </div>
      ))}
    </div>
  )
}

function Options({ app, look }) {
  const c = look.c
  const set = (key: string, value) => frameos.setState(key, value)
  const missing = look.typeface !== 'sans' && !look.family
  return (
    <div className={`shrink-0 flex flex-col gap-[6px] px-[${look.small ? 8 : 16}px] py-[8px] border-t ${c.line} ${c.page}`}>
      <Choice look={look} label="Text size" value={look.sizeName} options={[['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']]} onPick={(v) => set('textSize', v)} />
      <Choice look={look} label="Typeface" value={look.typeface} options={[['sans', 'Sans'], ['serif', 'Serif'], ['mono', 'Mono']]} onPick={(v) => set('typeface', v)} />
      <Choice look={look} label="Typewriter" value={look.typewriter ? 'on' : 'off'} options={[['off', 'Off'], ['on', 'On']]} onPick={(v) => set('typewriter', v === 'on')} />
      <Choice look={look} label="Focus" value={look.focus ? 'on' : 'off'} options={[['off', 'Off'], ['on', 'On']]} onPick={(v) => set('focusMode', v === 'on')} />
      <Choice look={look} label="Page" value={look.dark ? 'dark' : 'light'} options={[['light', 'Light'], ['dark', 'Dark']]} onPick={(v) => set('look', v === 'dark' ? 'night' : 'auto')} />
      {look.small ? null : (
        <span className={`text-[12px] leading-[17px] ${c.muted}`}>
          {missing
            ? `This frame has no ${look.typeface === 'serif' ? 'serif' : 'monospaced'} font: the Fonts scene's Get fonts adds some.`
            : 'Typewriter keeps the line you type on in one place. Focus hides this bar: Back brings it again.'}
          {look.compact ? '' : ' Keys: Ctrl+S saves, Ctrl+Z undoes, Ctrl+O lists the files, Ctrl+N starts a new one.'}
        </span>
      )}
    </div>
  )
}

function Page({ app, spot, doc, look }) {
  const c = look.c
  const t = look.type
  place(app, spot, doc, look)
  const sums = sumsOf(doc, t)
  const n = doc.lines.length
  const empty = n === 1 && !doc.lines[0]
  const scrolled = (e) => {
    doc.top = e.scrollTop
    // The lines in the field still cover what shows: nothing new to lay out.
    if (covers(doc, Math.max(0, e.scrollTop - look.padTop), look.boxH, t, 0)) return false
  }
  const change = (e) => {
    fieldChangedAt = Date.now()
    doc.changedAt = fieldChangedAt
    ui.blind = 0
    typed(doc, e.value, Date.now())
    edited(doc)
    keepTyping(doc)
  }
  const note = ui.note || (doc.error && !doc.dirty ? doc.error : '') || (ui.blind && Date.now() - ui.blind < 60000 ? 'Typed at the end. Tab, or a tap, puts the caret in the text.' : '')
  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div look="field" className={`flex flex-col flex-1 min-h-0 ${c.page}`}>
        <div className={`flex flex-col flex-1 min-h-0 overflow-y-auto ${c.page}`} scrollTop={doc.top} onScroll={scrolled}>
          <div className={`shrink-0 h-[${look.padTop + sums[doc.a]}px]`} />
          <div className="shrink-0 flex justify-center">
            {/* A focus: class of its own: no ring around the page, the caret says where the keys go. */}
            <textarea
              className={`shrink-0 w-[${look.width}px] ${t.body.cls} ${c.text} focus:${c.text.split(' ')[0]}`}
              value={windowText(doc)}
              placeholder={empty ? 'Start writing' : ''}
              onChange={change}
            >
              {shown(doc, look)}
            </textarea>
          </div>
          {empty && !look.small ? (
            <div className="shrink-0 flex justify-center pt-[12px]">
              <span className={`shrink-0 w-[${look.width}px] text-[13px] leading-[19px] ${c.muted}`}>
                {`A tap on the page brings the keyboard; on a keyboard, Tab puts the caret here. Everything is saved as you go, as plain text in the ${folderOf(app.state.folder)} folder.`}
              </span>
            </div>
          ) : null}
          <div className={`shrink-0 h-[${Math.max(0, sums[n] - sums[doc.b]) + look.padBottom}px]`} />
        </div>
      </div>
      {note ? (
        <div className={`shrink-0 px-[12px] py-[6px] text-[13px] leading-[18px] ${c.note}`} onClick={() => say('')}>
          {note}
        </div>
      ) : null}
      {ui.options ? <Options app={app} look={look} /> : null}
      {look.focus && !ui.options ? null : <Status app={app} spot={spot} doc={doc} look={look} />}
    </div>
  )
}

// ---------------------------------------------------------------- the files

function ago(at: number, now: number): string {
  const s = Math.max(0, (now - at) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} ${Math.floor(s / 3600) === 1 ? 'hour' : 'hours'} ago`
  if (s < 2 * 86400) return 'yesterday'
  const d = new Date(at)
  return `${d.getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]}`
}

// The list: the files opened lately first, newest first, then the folder's
// others by name.
export function rowsOf(spot, folder: string, paths: string[]) {
  const now = Date.now()
  const rows = []
  const seen = new Set()
  const inFolder = new Set(paths)
  for (const r of Array.isArray(spot.recent) ? spot.recent : []) {
    const ref = refOf(r)
    if (!ref) continue
    const here = ref.storage === 'assets' && ref.path.startsWith(folder + '/') && !ref.path.slice(folder.length + 1).includes('/')
    if (here && !inFolder.has(ref.path)) continue // gone from the folder
    seen.add(keyOf(ref))
    const where = here ? '' : ` · ${ref.path.includes('/') ? ref.path.slice(0, ref.path.lastIndexOf('/')) : ref.storage === 'internal' ? 'internal storage' : 'assets'}`
    rows.push({ ref, meta: `${r.edited ? 'Edited' : 'Opened'} ${ago(r.at || 0, now)}${where}` })
  }
  for (const path of paths) {
    const ref = { storage: 'assets', path }
    if (!seen.has(keyOf(ref))) rows.push({ ref, meta: '' })
  }
  return rows
}

function FileRow({ app, spot, look, row, open }) {
  const c = look.c
  const key = keyOf(row.ref)
  const close = () => {
    ui.menu = ''
    ui.renaming = ''
    ui.asking = ''
    keepUi()
  }
  if (ui.renaming === key) {
    const done = () => rename(app, spot, row.ref)
    return (
      <div className={`flex items-center gap-[8px] min-h-[56px] px-[12px] py-[8px] border-b ${c.line}`}>
        <input look="field" className={`flex-1 min-w-0 h-[38px] px-[8px] rounded-[6px] text-[16px] ${c.field}`}
          value={ui.name}
          onChange={(e) => {
            ui.name = String(e.target.value).slice(0, 80)
            keepUi()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') done()
          }} />
        <div look="primary" className={`shrink-0 h-[38px] px-[12px] flex items-center rounded-[6px] text-[14px] ${c.primary}`} onClick={done}>Rename</div>
        <div look="button" className={`shrink-0 h-[38px] px-[10px] flex items-center rounded-[6px] text-[14px] ${c.chip}`} onClick={close}>Cancel</div>
      </div>
    )
  }
  if (ui.asking === key) {
    return (
      <div className={`flex items-center gap-[8px] min-h-[56px] px-[12px] py-[8px] border-b ${c.line}`}>
        <span className="flex-1 min-w-0 truncate text-[15px]">{`Delete “${titleOf(row.ref.path)}”?`}</span>
        <div look="button" className={`shrink-0 h-[38px] px-[10px] flex items-center rounded-[6px] text-[14px] ${c.chip}`} onClick={close}>Cancel</div>
        <div look="primary" className={`shrink-0 h-[38px] px-[12px] flex items-center rounded-[6px] text-[14px] font-bold ${c.danger}`} onClick={() => remove(app, spot, row.ref)}>Delete</div>
      </div>
    )
  }
  if (ui.menu === key) {
    const canChange = writable(row.ref)
    return (
      <div className={`flex items-center gap-[8px] min-h-[56px] px-[12px] py-[8px] border-b ${c.line}`}>
        <span className="flex-1 min-w-0 truncate text-[15px]">{titleOf(row.ref.path)}</span>
        {canChange ? (
          <div look="button" className={`shrink-0 h-[38px] px-[10px] flex items-center rounded-[6px] text-[14px] ${c.chip}`}
            onClick={() => {
              ui.menu = ''
              ui.renaming = key
              ui.name = titleOf(row.ref.path)
              keepUi()
            }}>
            Rename
          </div>
        ) : null}
        {canChange ? (
          <div look="button" className={`shrink-0 h-[38px] px-[10px] flex items-center rounded-[6px] text-[14px] ${c.chip}`}
            onClick={() => {
              ui.menu = ''
              ui.asking = key
              keepUi()
            }}>
            Delete
          </div>
        ) : (
          <span className={`shrink-0 text-[13px] ${c.muted}`}>Read only</span>
        )}
        <div look="button" className={`shrink-0 h-[38px] px-[10px] flex items-center rounded-[6px] text-[14px] ${c.chip}`} onClick={close}>Cancel</div>
      </div>
    )
  }
  return (
    <div look={open ? 'picked' : 'option'} className={`flex items-center min-h-[56px] border-b ${c.line} ${open ? c.rowOn : c.row}`}>
      <div className="flex-1 min-w-0 flex flex-col justify-center pl-[14px] py-[8px]" onClick={() => openRef(app, spot, row.ref)}>
        <span className="truncate text-[16px] leading-[22px]">{titleOf(row.ref.path)}</span>
        {row.meta ? <span look="muted" className={`truncate text-[12px] leading-[16px] ${open ? '' : c.muted}`}>{row.meta}</span> : null}
      </div>
      <div className="shrink-0 w-[48px] h-[56px] flex items-center justify-center" onClick={() => {
        ui.menu = key
        ui.renaming = ''
        ui.asking = ''
        keepUi()
      }}>
        <Icon d={ICONS.more} size={22} width={3} />
      </div>
    </div>
  )
}

function Files({ app, spot, look }) {
  const c = look.c
  const folder = folderOf(app.state.folder)
  const rows = rowsOf(spot, folder, filesIn(folder))
  const openKey = current ? current.key : ''
  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div look="bar" className={`shrink-0 flex items-center gap-[8px] h-[${(look.small ? 44 : 54) + look.lift}px] pt-[${look.lift}px] px-[${Math.max(look.small ? 6 : 12, look.ends)}px] border-b ${c.line}`}>
        {current ? (
          <div look="button" className={`shrink-0 h-[40px] px-[6px] flex items-center rounded-[6px] ${c.button}`} onClick={() => showPage(spot)}>
            <Icon d={ICONS.back} size={22} />
          </div>
        ) : null}
        <span className={`flex-1 min-w-0 truncate ${look.small ? 'text-[17px]' : 'text-[20px]'} font-bold`}>{folder.split('/').pop()}</span>
        <div look="primary" className={`shrink-0 h-[38px] px-[12px] flex items-center gap-[6px] rounded-[6px] text-[15px] ${c.primary}`} onClick={() => openRef(app, spot, null)}>
          <Icon d={ICONS.plus} size={16} />
          <span>New</span>
        </div>
      </div>
      {ui.note ? (
        <div className={`shrink-0 px-[12px] py-[6px] text-[13px] leading-[18px] ${c.note}`} onClick={() => say('')}>{ui.note}</div>
      ) : null}
      <div className={`flex-1 min-h-0 overflow-y-auto mb-[${Math.ceil(look.corner * 0.35)}px]`}>
        {rows.length ? (
          rows.map((row) => <FileRow app={app} spot={spot} look={look} row={row} open={keyOf(row.ref) === openKey} />)
        ) : (
          <div className={`p-[20px] text-[15px] leading-[22px] ${c.muted}`}>
            {`Nothing written yet. New starts a page; it is saved in the ${folder} folder once you type.`}
          </div>
        )}
      </div>
    </div>
  )
}

// ------------------------------------------------------------- the actions

function showFiles(app, spot) {
  leave(app, spot)
  forgetList()
  spot.view = 'files'
  ui = { ...ui, options: false, menu: '', renaming: '', asking: '', note: '' }
  keepUi()
  saveSpot(spot)
}
function showPage(spot) {
  spot.view = 'page'
  ui = { ...ui, menu: '', renaming: '', asking: '', note: '' }
  keepUi()
  saveSpot(spot)
}

function undo(app, spot, back: boolean) {
  const doc = current
  if (!doc) return
  if (undoStep(doc, back, Date.now())) {
    edited(doc)
    save(app, spot)
  }
}

function rename(app, spot, ref: Ref) {
  const why = nameProblem(ui.name)
  if (why) return say(why)
  const open = current && sameRef(current.ref, ref)
  if (open) save(app, spot)
  let text = ''
  if (open) text = textOf(current)
  else {
    const read = readText(ref, embeddedOf(app))
    if (read.error) return say(read.error)
    text = read.text || ''
  }
  const done = renameFile(ref, ui.name, text)
  if (done.path) {
    const to = { storage: ref.storage, path: done.path }
    const was = (Array.isArray(spot.recent) ? spot.recent : []).find((r) => refOf(r) && sameRef(refOf(r), ref))
    forgetRecent(spot, ref)
    if (was) spot.recent = [{ ...was, path: done.path }, ...spot.recent]
    if (open) {
      current.ref = to
      current.key = keyOf(to)
      spot.open = { storage: to.storage, path: to.path }
    }
  }
  ui.renaming = ''
  ui.note = done.error || ''
  keepUi()
  forgetList()
  saveSpot(spot)
}

function remove(app, spot, ref: Ref) {
  const ok = removeFile(ref)
  ui.asking = ''
  ui.note = ok ? '' : `Could not delete ${baseName(ref.path)}.`
  keepUi()
  if (ok) {
    forgetRecent(spot, ref)
    forgetList()
    if (current && sameRef(current.ref, ref)) {
      frameos.remember('typing', null)
      frameos.remember('unsaved', null)
      current = null
      spot.open = null
    }
  }
  saveSpot(spot)
}

const toggle = (app, key: string) => frameos.setState(key, !on(app.state[key]))
function resize(app, by: number) {
  const names = ['small', 'medium', 'large']
  const at = names.indexOf(String(app.state.textSize || 'medium'))
  const next = names[Math.max(0, Math.min(2, (at < 0 ? 1 : at) + by))]
  frameos.setState('textSize', next)
}

// Keys the field does not take: Ctrl (or Cmd) with a letter, and the keys
// typed while the field did not have the keyboard (a keyboard's first keys,
// before a tap or a Tab): those go on at the end of the text.
function keyDown(app, payload) {
  const spot = readSpot(app)
  const key = String(payload.key || '')
  const lower = key.toLowerCase()
  if ((payload.ctrl || payload.meta) && !payload.alt) {
    if (lower === 's') return save(app, spot), true
    if (lower === 'z') return undo(app, spot, !payload.shift), true
    if (lower === 'y') return undo(app, spot, false), true
    if (lower === 'o') return showFiles(app, spot), true
    if (lower === 'n') return openRef(app, spot, null), true
    if (lower === 'f' && payload.shift) return toggle(app, 'focusMode'), true
    if (lower === 't' && payload.shift) return toggle(app, 'typewriter'), true
    if (key === '=' || key === '+') return resize(app, 1), true
    if (key === '-') return resize(app, -1), true
    return false
  }
  if ((spot.view || 'page') !== 'page' || !current || Date.now() - fieldChangedAt < 300) return false
  // A keyboard typing at the end: Enter and Backspace there too.
  if (ui.blind && Date.now() - ui.blind < 60000 && (key === 'Enter' || key === 'Backspace')) {
    append(current, key === 'Enter' ? '\n' : '\b', Date.now())
    edited(current)
    keepTyping(current)
    ui.blind = Date.now()
    keepUi()
    return true
  }
  return false
}

function typedElsewhere(app, text: string) {
  const spot = readSpot(app)
  if ((spot.view || 'page') !== 'page' || !text || Date.now() - fieldChangedAt < 300) return false
  const doc = docFor(app, spot)
  append(doc, text, Date.now())
  edited(doc)
  keepTyping(doc)
  ui.blind = Date.now()
  keepUi()
  return true
}

export function onEvent(app, context) {
  readUi()
  const event = context.event
  const spot = readSpot(app)
  if (event === 'close') {
    leave(app, spot)
    return false
  }
  if (event === 'open') {
    // Read again on the way back: another scene may have changed the file.
    if (current && !current.dirty) current = null
    forgetList()
    fonts = null
    return false
  }
  if (event === 'keyDown' || event === 'textInput') keyAt = Date.now()
  if (event === 'keyDown') return keyDown(app, context.payload || {})
  if (event === 'textInput') return typedElsewhere(app, String((context.payload || {}).text || ''))
  if (event !== 'back') return false
  // The frame's Back: what is open on the page goes first, then the list
  // goes back to the page, and focus mode shows its bar again.
  if (ui.renaming || ui.asking || ui.menu || ui.note) {
    ui = { ...ui, renaming: '', asking: '', menu: '', note: '' }
    keepUi()
    return true
  }
  if (ui.options) {
    ui.options = false
    keepUi()
    return true
  }
  if (spot.view === 'files') {
    showPage(spot)
    return true
  }
  if (on(app.state.focusMode)) {
    frameos.setState('focusMode', false)
    return true
  }
  return false
}

// The text written once the typing pauses (a few seconds; longer on
// e-paper, where showing "Saved" is a refresh), and at least every half
// minute while it goes on: the frame renders again when that is due.
function saveWhenDue(app, spot, doc) {
  if (!doc.dirty) return
  const now = Date.now()
  const idle = app.frame.fast === false ? 4000 : 2500
  const due = Math.min(doc.editedAt + idle, (doc.dirtySince || now) + 30000)
  if (doc.failedAt && now - doc.failedAt < 60000) return frameos.setNextSleep(Math.max(1, (doc.failedAt + 60000 - now) / 1000))
  if (now >= due - 100) save(app, spot)
  if (doc.dirty) frameos.setNextSleep(Math.max(0.5, (Math.max(due, now + 500) - now) / 1000))
}

// A fresh start, for the app's tests: nothing open, nothing kept here.
export function forgetAll() {
  current = null
  ui = { options: false, menu: '', renaming: '', name: '', asking: '', note: '', blind: 0 }
  uiRead = false
  spotSaved = ''
  fonts = null
  fieldChangedAt = 0
  keyAt = 0
  forgetList()
}

export function get(app, context) {
  readUi()
  const spot = readSpot(app)
  spotSaved = spotSaved || JSON.stringify(spot)
  opened(app, spot)
  // A round panel shows the circle inside its square: the page goes in the
  // square inside that circle.
  const round = context?.round === true
  const W = context?.imageWidth ?? app.frame.width
  const H = context?.imageHeight ?? app.frame.height
  const side = round ? Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2) : 0
  const look = lookOf(app, round ? { ...context, imageWidth: side, imageHeight: side } : context, ui)
  const doc = docFor(app, spot)
  saveWhenDue(app, spot, doc)
  if (doc.dirty === false) doc.dirtySince = 0
  const view = spot.view === 'files' ? 'files' : 'page'
  saveSpot(spot)
  const page = (
    <div look="page" className={`flex flex-col w-full h-full ${look.c.page}`}>
      {view === 'files' ? <Files app={app} spot={spot} look={look} /> : <Page app={app} spot={spot} doc={doc} look={look} />}
    </div>
  )
  if (!round) return page
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${look.c.page}`}>
      <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px] w-[${side}px] h-[${side}px]`}>{page}</div>
    </div>
  )
}
