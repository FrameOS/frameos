// @name Handwriting notes
// @background #fffdf7
// @refresh 3600
// A notebook for handwriting with a finger or a stylus: lined, squared,
// dotted or plain paper, a pen, a highlighter that stays under the ink, and
// an eraser that lifts whole strokes. A notebook has pages (back and
// forward turn them, so do the arrows), and every page is saved as its own
// SVG file in the assets folder ("Notes/<notebook> p01.svg", ...), which
// opens as a plain picture anywhere.
//
// How it draws: the page is a canvas (frameos.canvas). A pen stroke keeps
// every point the finger passes and is drawn into it once, as one smooth
// curve through them (ink.ts), a piece at a time while the finger moves, as
// fast as the panel goes: every move on an LCD, and on e-paper one partial
// update after another, each with all the finger wrote while the one before
// was on the glass (a move that waited brings the positions it stood for, so
// letters keep their curves). The frame repaints only the piece drawn. Anything
// that changes what is under the ink (a highlight, an erased stroke, an
// undo) puts back only the box it touched: paper, highlights, the paper's
// lines, then the ink, clipped to the box. The page showing is kept in the
// scene's state (`notebook`, on disk); the other pages are their files.
//
// A frame with keys and no touch screen writes nothing: there the page is a
// picture, with no canvas, and the keys turn the pages and open notebooks.
// So is a frame with no room for the canvas, where the picture is drawn
// whole at every change.
import { Icon, ICONS, Sheet, SheetBar, Action, FileRow, NameForm, setZoom, z } from './ui'
import {
  safeName, safeFolder, listFiles, writeText, readText, svgRoot, svgElements, numbers, pathRuns, hexColor, xml,
  baseName, stamp,
} from './files'
import { strokeBox, unionBox, boxesMeet, strokeNear, pointCount, inkPiece, inkPath, inkPoints, addPoint, inkPacer } from './ink'

const PENS = ['#1f2937', '#1d4ed8', '#b91c1c', '#15803d']
const PEN_NAMES = ['Ink', 'Blue', 'Red', 'Green']
const MARKS = ['#fde68a', '#bbf7d0', '#fbcfe8', '#bfdbfe']
const MARK_NAMES = ['Yellow', 'Green', 'Pink', 'Blue']
const PEN_WIDTHS = [2.5, 4.5] // at 480 px of the page's shorter side
const MARK_WIDTH = 18
const ERASER = 10 // how close to a stroke the eraser lifts it
const STYLES = ['lined', 'grid', 'dotted', 'plain']
const STYLE_NAMES = { lined: 'Lined', grid: 'Squared', dotted: 'Dotted', plain: 'Plain' }
const MAX_POINTS = 6000 // a page's points: the page is kept in state, and drawn again into a fresh canvas

const highContrast = (app) => {
  const mode = app.state.contrast || 'auto'
  return mode === 'high' || (mode === 'auto' && app.frame.color === false)
}

const THEMES = {
  color: {
    paper: '#fffdf7',
    rule: '#bfdbfe',
    margin: '#fca5a5',
    page: 'bg-[#fffdf7] text-slate-800',
    bar: 'bg-[#1e293b] text-white',
    tool: 'text-white active:bg-white/20',
    toolOn: 'bg-sky-300 text-slate-900',
    toolOff: 'text-slate-500',
    pill: 'bg-[#1e293b] text-white',
    panel: 'bg-[#1e293b] text-white',
    swatch: 'border-2 border-white/30',
    swatchOn: 'border-4 border-sky-300',
    cover: 'bg-slate-900/40',
    sheet: 'bg-white text-slate-800',
    sheetBar: 'bg-slate-100',
    ghost: 'active:bg-slate-200',
    muted: 'text-slate-500',
    button: 'bg-slate-100 text-slate-800 active:bg-slate-200',
    primary: 'bg-[#1e293b] text-white active:bg-slate-700',
    danger: 'bg-rose-700 text-white active:bg-rose-800',
    row: 'bg-slate-50 active:bg-slate-100',
    rowOn: 'bg-sky-50 border-2 border-sky-300',
    field: 'bg-slate-100 focus:bg-sky-50',
    accentText: 'text-sky-700',
    list: 'bg-slate-100 text-slate-800',
    chip: 'bg-white text-slate-700 border-2 border-slate-200',
    chipOn: 'bg-sky-100 text-slate-900 border-2 border-sky-400',
    note: 'bg-[#1e293b] text-white',
  },
  // Colour e-paper (a Spectra's six inks): white paper, the rules and the
  // margin in solid inks, the bar black: pale tints dither to speckle there.
  ink: null,
  high: {
    paper: '#ffffff',
    rule: '#000000',
    margin: '#000000',
    page: 'bg-white text-black',
    bar: 'bg-white text-black border-b-2 border-black',
    tool: 'text-black',
    toolOn: 'bg-black text-white',
    toolOff: 'text-black',
    pill: 'bg-white text-black border-2 border-black',
    panel: 'bg-white text-black border-2 border-black',
    swatch: 'border-2 border-black',
    swatchOn: 'border-4 border-black',
    cover: '',
    sheet: 'bg-white text-black border-4 border-black',
    sheetBar: 'bg-white border-b-2 border-black',
    ghost: '',
    muted: 'text-black',
    button: 'bg-white text-black border-2 border-black',
    primary: 'bg-black text-white',
    danger: 'bg-black text-white',
    row: 'bg-white border-2 border-black',
    rowOn: 'bg-white border-4 border-black',
    field: 'bg-white border-2 border-black',
    accentText: 'text-black',
    list: 'bg-white text-black',
    chip: 'bg-white text-black border-2 border-black',
    chipOn: 'bg-black text-white border-2 border-black',
    note: 'bg-black text-white',
  },
}

THEMES.ink = {
  ...THEMES.color,
  paper: '#ffffff',
  rule: '#0000ff',
  margin: '#ff0000',
  dot: '#0000ff',
  page: 'bg-white text-black',
  bar: 'bg-black text-white',
  toolOn: 'bg-white text-black',
  toolOff: 'text-white',
  pill: 'bg-black text-white',
  panel: 'bg-black text-white',
  sheetBar: 'bg-white border-b-2 border-black',
  muted: 'text-black',
  row: 'bg-white border-2 border-black',
  rowOn: 'bg-white border-4 border-blue-700',
  list: 'bg-white text-black',
  chip: 'bg-white text-black border-2 border-black',
  chipOn: 'bg-black text-white border-2 border-black',
  note: 'bg-black text-white',
}

// ------------------------------------------------------------------ state

// The notebook open (`notebook`, private, on disk): its name, paper style,
// page size, the page showing and how many there are, that page's strokes
// ([color, width, x0, y0, ...]; a highlight's color starts with "h:"),
// whether that page changed since its file was written, and dates.
let book = null
const loadBook = (app) => {
  const kept = app.state.notebook
  if (kept && typeof kept === 'object' && kept.name && Array.isArray(kept.strokes) && kept.w > 0) return kept
  return null
}
const commit = () => frameos.setState('notebook', book)

// The view (list or page), the tool, what is open: the app's own.
let ui = null
const UI_DEFAULTS = { view: '', tool: 'pen', pen: 0, mark: 0, width: 0, panel: '', draft: '', style: '', asking: '', note: '' }
const loadUi = () => Object.assign({}, UI_DEFAULTS, frameos.recall('ui') || {})
const setUi = (patch) => {
  Object.assign(ui, patch)
  frameos.remember('ui', ui)
}
const note = (text) => setUi({ note: text })

let folder = 'Notes'
let hc = false
let T = THEMES.color
let fast = true // the panel shows a change at once (an LCD): app.frame.fast
let keysOnly = false // no touch screen: noGlass()

// A frame with keys and no glass to touch: an ESP32 whose event map (the
// frame's, the button standard's) binds no edge swipe, which every touch
// preset's does.
const noGlass = (app) => {
  const map = app.frame.eventMap
  return app.frame.embedded === true && Array.isArray(map) && map.length > 0 &&
    !map.some((rule) => rule && rule.event === 'edgeSwipe')
}

// ------------------------------------------------------------------ files

const pageFile = (name, page) => `${folder}/${name} p${String(page + 1).padStart(2, '0')}.svg`
const INDEX = () => `${folder}/notebooks.json`

// Every notebook in the folder, from its page files: {name: pages}.
const notebooks = () => {
  const found = {}
  for (const path of listFiles(folder, ['.svg'])) {
    const m = /^(.*) p(\d+)\.svg$/i.exec(baseName(path))
    if (m) found[m[1]] = Math.max(found[m[1]] || 0, Number(m[2]))
  }
  return found
}

// When each notebook was made and last written: a small index beside the
// pages, else the first page's own data-created / data-modified.
const readIndex = () => {
  try {
    const parsed = JSON.parse(readText(INDEX()) || '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (e) {
    return {}
  }
}
const writeIndex = (index) => writeText(INDEX(), JSON.stringify(index, null, 1) + '\n')
const touchIndex = (name, pages) => {
  const index = readIndex()
  const now = Date.now()
  const had = index[name] || {}
  index[name] = { created: had.created || book?.created || now, modified: now, pages }
  writeIndex(index)
}

const paperLines = (style, w, h, x0, y0, x1, y1, scale) => {
  // The paper's lines inside a box, in the page's units, as one path (lines)
  // or a list of dots. The rule is gap apart, the first a gap and a half down.
  const gap = Math.round(Math.min(w, h) / 12)
  const lines = []
  const dots = []
  if (style === 'lined' || style === 'grid') {
    for (let y = gap * 1.5; y < h; y += gap) if (y >= y0 - 1 && y <= y1 + 1) lines.push(`M${Math.max(0, x0 - 1)} ${y}H${Math.min(w, x1 + 1)}`)
  }
  if (style === 'grid') {
    for (let x = gap / 2; x < w; x += gap) if (x >= x0 - 1 && x <= x1 + 1) lines.push(`M${x} ${Math.max(0, y0 - 1)}V${Math.min(h, y1 + 1)}`)
  }
  if (style === 'dotted') {
    for (let y = gap * 1.5; y < h; y += gap) {
      if (y < y0 - 2 || y > y1 + 2) continue
      for (let x = gap / 2; x < w; x += gap) if (x >= x0 - 2 && x <= x1 + 2) dots.push(x, y)
    }
  }
  return { lines: lines.join(''), dots, gap }
}

// A page as an SVG file: the paper, the highlights, the paper's lines and
// the ink, a polyline per stroke. data- attributes say what the notebook
// needs to open it again; the paper's lines are marked so they are not read
// back as ink.
const pageText = (page, strokes) => {
  const { w, h, style, name } = book
  const paper = '#fffdf7'
  const { lines, dots, gap } = paperLines(style, w, h, 0, 0, w, h, 1)
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" data-frameos="notes"` +
      ` data-notebook="${xml(name)}" data-page="${page + 1}" data-paper-style="${style}"` +
      ` data-created="${new Date(book.created || Date.now()).toISOString()}" data-modified="${new Date().toISOString()}">`,
    `<title>${xml(name)}, page ${page + 1}</title>`,
    `<desc>A page of handwritten notes from FrameOS.</desc>`,
    `<rect width="${w}" height="${h}" fill="${paper}" data-layer="paper"/>`,
  ]
  // The curve as drawn; data-ink says its points are the path's own (ink.ts
  // inkPoints), so the page opens again exactly.
  const line = (stroke, color, tool) => {
    if (stroke.length <= 4) return `<circle cx="${stroke[2]}" cy="${stroke[3]}" r="${Number(stroke[1]) / 2}" fill="${color}"${tool}/>`
    return `<path d="${inkPath(stroke)}" fill="none" stroke="${color}" stroke-width="${stroke[1]}" stroke-linecap="round" stroke-linejoin="round" data-ink="smooth"${tool}/>`
  }
  for (const stroke of strokes) if (String(stroke[0]).startsWith('h:')) out.push(line(stroke, String(stroke[0]).slice(2), ' data-tool="highlighter"'))
  if (lines) out.push(`<path d="${lines}" fill="none" stroke="#bfdbfe" stroke-width="1" data-layer="paper"/>`)
  if (style === 'lined') out.push(`<path d="M${Math.round(gap * 1.5)} 0V${h}" fill="none" stroke="#fca5a5" stroke-width="1" data-layer="paper"/>`)
  if (dots.length) {
    const d = []
    for (let i = 0; i < dots.length; i += 2) d.push(`M${dots[i] - 1} ${dots[i + 1] - 1}h2v2h-2z`)
    out.push(`<path d="${d.join('')}" fill="#94a3b8" data-layer="paper"/>`)
  }
  for (const stroke of strokes) if (!String(stroke[0]).startsWith('h:')) out.push(line(stroke, stroke[0], ''))
  out.push('</svg>')
  return out.join('\n') + '\n'
}

// A page file back into strokes; anything marked as paper is left out, and
// what the reader does not know (fills, text) is skipped.
const parsePage = (text) => {
  const root = svgRoot(text || '')
  if (!root) return null
  const strokes = []
  const q = (v) => Math.round(v * 2) / 2
  for (const [tag, a] of svgElements(text, ['polyline', 'line', 'path', 'circle'])) {
    if (a['data-layer'] === 'paper') continue
    const mark = a['data-tool'] === 'highlighter'
    if (tag === 'circle') {
      const fill = hexColor(a.fill)
      if (fill && parseFloat(a.r) > 0) strokes.push([(mark ? 'h:' : '') + fill, q(parseFloat(a.r) * 2), q(parseFloat(a.cx) - root.x), q(parseFloat(a.cy) - root.y)])
      continue
    }
    const color = hexColor(a.stroke)
    if (!color) continue
    const width = q(parseFloat(a['stroke-width']) || 1)
    const runs = tag === 'line' ? [[a.x1, a.y1, a.x2, a.y2].map((v) => parseFloat(v || '0'))]
      : tag === 'path' ? (a['data-ink'] === 'smooth' ? [inkPoints(a.d)] : pathRuns(a.d)) : [numbers(a.points)]
    for (const run of runs) {
      if (run.length < 2) continue
      const stroke = [(mark ? 'h:' : '') + color, width]
      for (let i = 0; i + 1 < run.length; i += 2) stroke.push(q(run[i] - root.x), q(run[i + 1] - root.y))
      strokes.push(stroke)
    }
  }
  return { w: root.w, h: root.h, style: STYLES.includes(root.attrs['data-paper-style']) ? root.attrs['data-paper-style'] : '', strokes }
}

// The page showing into its file, if it changed.
const savePage = () => {
  if (!book || !book.dirty) return true
  if (!writeText(pageFile(book.name, book.page), pageText(book.page, book.strokes))) {
    note('Could not save: does the scene have the "writes assets folder" permission?')
    return false
  }
  book.dirty = false
  book.modified = Date.now()
  touchIndex(book.name, book.pages)
  commit()
  return true
}

// Another page of the notebook showing: this one saved, that one read.
const goToPage = (page) => {
  if (!book || page < 0 || page >= book.pages || page === book.page) return
  if (!savePage()) return
  const parsed = parsePage(readText(pageFile(book.name, page)))
  book.page = page
  book.strokes = parsed ? parsed.strokes : []
  book.gen = (book.gen || 0) + 1
  frameos.remember('undo', [])
  commit()
}
const addPage = () => {
  if (!savePage()) return
  book.page = book.pages
  book.pages += 1
  book.strokes = []
  book.dirty = true // an empty page is a file too, so the count holds
  book.gen = (book.gen || 0) + 1
  frameos.remember('undo', [])
  savePage()
  commit()
}

const openBook = (name) => {
  if (book && book.name !== name) savePage()
  const pages = notebooks()[name] || 0
  const parsed = parsePage(readText(pageFile(name, 0)))
  if (!parsed) {
    note(`The first page of ${name} could not be read`)
    return
  }
  const index = readIndex()[name] || {}
  book = {
    name, style: parsed.style || 'lined', w: parsed.w, h: parsed.h, page: 0, pages: Math.max(1, pages), strokes: parsed.strokes,
    dirty: false, created: index.created || Date.now(), modified: index.modified || Date.now(), gen: (book?.gen || 0) + 1,
  }
  frameos.remember('undo', [])
  commit()
  setUi({ view: 'page', panel: '', asking: '' })
}

const newBook = (name, style, w, h) => {
  if (book) savePage()
  const taken = notebooks()
  let unique = name
  for (let n = 2; taken[unique]; n++) unique = `${name} ${n}`
  book = { name: unique, style, w, h, page: 0, pages: 1, strokes: [], dirty: true, created: Date.now(), modified: Date.now(), gen: (book?.gen || 0) + 1 }
  frameos.remember('undo', [])
  savePage()
  commit()
  setUi({ view: 'page', panel: '', asking: '', note: `${unique}: a new notebook` })
}

const deleteBook = (name) => {
  const pages = notebooks()[name] || 0
  for (let p = 0; p < pages; p++) frameos.deleteAsset(pageFile(name, p))
  const index = readIndex()
  delete index[name]
  writeIndex(index)
  if (book && book.name === name) {
    book = null
    frameos.setState('notebook', null)
  }
}

// The page showing goes; the pages after it move up one.
const deletePage = () => {
  if (!book) return
  if (book.pages <= 1) {
    book.strokes = []
    book.dirty = true
    book.gen = (book.gen || 0) + 1
    savePage()
    return
  }
  for (let p = book.page + 1; p < book.pages; p++) {
    const text = readText(pageFile(book.name, p))
    if (text !== null) writeText(pageFile(book.name, p - 1), text.replace(/data-page="\d+"/, `data-page="${p}"`).replace(/, page \d+<\/title>/, `, page ${p}</title>`))
  }
  frameos.deleteAsset(pageFile(book.name, book.pages - 1))
  book.pages -= 1
  const page = Math.min(book.page, book.pages - 1)
  const parsed = parsePage(readText(pageFile(book.name, page)))
  book.page = page
  book.strokes = parsed ? parsed.strokes : []
  book.dirty = false
  book.gen = (book.gen || 0) + 1
  touchIndex(book.name, book.pages)
  frameos.remember('undo', [])
  commit()
}

// ------------------------------------------------------------------- view

let PW = 800 // the page area, in the UI's pixels
let PH = 420
let k = 1
let CW = 800
let CH = 420
let s = 1
let ox = 0
let oy = 0
let canvas = null

const fitView = () => {
  s = Math.min(PW / book.w, PH / book.h)
  ox = (PW - book.w * s) / 2
  oy = (PH - book.h * s) / 2
}
const px = (v, o) => v * s * k + o * k
const mx = (v) => px(v, ox)
const my = (v) => px(v, oy)
const pageX = (x) => Math.round(((x - ox) / s) * 2) / 2
const pageY = (y) => Math.round(((y - oy) / s) * 2) / 2
const unit = () => Math.min(book.w, book.h) / 480
const isMark = (stroke) => String(stroke[0]).startsWith('h:')

const inkOf = (stroke) => (hc ? '#000000' : String(stroke[0]))
const markOf = (stroke) => (hc ? '#ffffff' : String(stroke[0]).slice(2))

// A stroke's curve (ink.ts) as SVG in canvas pixels: the whole of it, or the
// path data of a piece of it (`d`).
const curveEl = (d, color, width) => (
  <path d={d} fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />
)
// A pen stroke as SVG in canvas pixels.
const inkEl = (stroke, d = null) => {
  const width = Number(stroke[1]) * s * k
  if (stroke.length <= 4) return <circle cx={px(stroke[2], ox)} cy={px(stroke[3], oy)} r={width / 2} fill={inkOf(stroke)} />
  return curveEl(d || inkPath(stroke, mx, my), inkOf(stroke), width)
}
// A highlight: a light band; in high contrast, a band outlined in black.
const markEl = (stroke, d = null) => {
  const width = Number(stroke[1]) * s * k
  const one = (color, w) => stroke.length <= 4
    ? <circle cx={px(stroke[2], ox)} cy={px(stroke[3], oy)} r={w / 2} fill={color} />
    : curveEl(d || inkPath(stroke, mx, my), color, w)
  if (!hc) return one(markOf(stroke), width)
  return <g>{one('#000000', width)}{one('#ffffff', Math.max(1, width - 4 * k))}</g>
}
// The paper's lines inside a box of the canvas.
const paperEl = (x0, y0, x1, y1) => {
  const { lines, dots, gap } = paperLines(book.style, book.w, book.h, (x0 / k - ox) / s, (y0 / k - oy) / s, (x1 / k - ox) / s, (y1 / k - oy) / s, 1)
  const t = `translate(${ox * k} ${oy * k}) scale(${s * k})`
  const r = Math.max(1, 1.3 * k)
  return (
    <g>
      {lines ? <path d={lines} transform={t} fill="none" stroke={T.rule} strokeWidth={1 / s} strokeDasharray={hc ? `${2 / s} ${3 / s}` : undefined} /> : null}
      {book.style === 'lined' ? <path d={`M${Math.round(gap * 1.5)} 0V${book.h}`} transform={t} fill="none" stroke={T.margin} strokeWidth={1 / s} /> : null}
      {dots.length ? (
        <g>
          {Array.from({ length: dots.length / 2 }, (_, i) => (
            <circle cx={px(dots[i * 2], ox)} cy={px(dots[i * 2 + 1], oy)} r={r} fill={hc ? '#000000' : T.dot || '#94a3b8'} />
          ))}
        </g>
      ) : null}
    </g>
  )
}

// One box of the page (canvas pixels) drawn again, clipped to it: paper,
// highlights, the paper's lines, the ink.
const repaintBox = (x0, y0, x1, y1) => {
  x0 = Math.max(0, Math.floor(x0) - 1)
  y0 = Math.max(0, Math.floor(y0) - 1)
  x1 = Math.min(CW, Math.ceil(x1) + 1)
  y1 = Math.min(CH, Math.ceil(y1) + 1)
  if (x1 <= x0 || y1 <= y0) return
  const box = [(x0 / k - ox) / s, (y0 / k - oy) / s, (x1 / k - ox) / s, (y1 / k - oy) / s]
  const inside = book.strokes.filter((stroke) => boxesMeet(strokeBox(stroke), box))
  frameos.draw(canvas, (
    <g>
      <svg x={x0} y={y0} width={x1 - x0} height={y1 - y0} viewBox={`${x0} ${y0} ${x1 - x0} ${y1 - y0}`}>
        <rect x={x0} y={y0} width={x1 - x0} height={y1 - y0} fill={T.paper} />
        {inside.filter(isMark).map(markEl)}
        {paperEl(x0, y0, x1, y1)}
        {inside.filter((stroke) => !isMark(stroke)).map(inkEl)}
      </svg>
    </g>
  ))
}
const repaint = (box) => {
  // No canvas (keys only): the next render draws the page again.
  if (!canvas) book.gen = (book.gen || 0) + 1
  else repaintBox(px(box[0], ox), px(box[1], oy), px(box[2], ox), px(box[3], oy))
}
const paintAll = () => {
  frameos.clear(canvas, T.paper)
  frameos.draw(canvas, <g>{book.strokes.filter(isMark).map(markEl)}</g>)
  frameos.draw(canvas, paperEl(0, 0, CW, CH))
  const ink = book.strokes.filter((stroke) => !isMark(stroke))
  for (let i = 0; i < ink.length; i += 60) frameos.draw(canvas, <g>{ink.slice(i, i + 60).map(inkEl)}</g>)
}

// ---------------------------------------------------------------- drawing

// The stroke under the finger, and what the eraser lifted so far. Every
// point the finger passes is kept: a move that came while the frame was busy
// brings the ones it stood for (e.points). What of it the frame has not shown
// yet is drawn into the canvas when it does (drawLive, from the page's
// render): at every picture, as fast as the panel goes (inkPacer), and the
// rest when the finger lifts. Kept with remember
// now and then, so a new interpreter between two renders goes on with it.
let live = null
let liveDrawn = 0 // its segments in the canvas (ink.ts inkPiece)
let liveKeptAt = 0
const pacer = inkPacer()
const liveStroke = () => live || (live = frameos.recall('live') || null)
const setLive = (stroke) => {
  live = stroke
  liveDrawn = 0
  liveKeptAt = Date.now()
  frameos.remember('live', stroke)
}
const keepLive = () => {
  if (live && live[0] !== 'eraser' && Date.now() - liveKeptAt > 500) {
    liveKeptAt = Date.now()
    frameos.remember('live', live)
  }
}
// The event's positions, in page units: the ones a coalesced move stood for,
// then its own.
const positions = (e) => {
  const out = []
  const passed = Array.isArray(e.points) ? e.points : []
  for (let i = 0; i + 1 < passed.length; i += 2) out.push(pageX(passed[i]), pageY(passed[i + 1]))
  if (Number.isFinite(e.localX) && Number.isFinite(e.localY)) out.push(pageX(e.localX), pageY(e.localY))
  return out
}
// What of the live stroke the canvas does not hold yet, into it.
const drawLive = (final) => {
  const stroke = live
  if (!stroke || !canvas || stroke[0] === 'eraser') return
  const piece = inkPiece(stroke, liveDrawn, final, mx, my)
  if (piece.d) frameos.draw(canvas, isMark(stroke) ? markEl(stroke, piece.d) : inkEl(stroke, piece.d))
  liveDrawn = piece.drawn
}
const pushUndo = (op) => {
  const ops = frameos.recall('undo') || []
  ops.push(op)
  frameos.remember('undo', ops.slice(-30))
}
const changed = () => {
  book.dirty = true
  commit()
}

// Lift every stroke the eraser touches at (x, y); the boxes they left go
// back to what is under them.
const eraseAt = (x, y) => {
  const reach = ERASER * unit()
  const lifted = []
  let box = null
  for (let i = book.strokes.length - 1; i >= 0; i--) {
    const stroke = book.strokes[i]
    const b = strokeBox(stroke)
    if (x < b[0] - reach || x > b[2] + reach || y < b[1] - reach || y > b[3] + reach) continue
    if (strokeNear(stroke, x, y, reach)) {
      lifted.push([i, stroke])
      box = unionBox(box, b)
      book.strokes.splice(i, 1)
    }
  }
  if (!lifted.length) return
  const erased = frameos.recall('erased') || []
  for (const item of lifted) erased.push(item)
  frameos.remember('erased', erased)
  repaint(box)
  changed() // in state at once: the next render reads the page from there
}

// A handler on the page says whether the frame shows what it did now
// (true) or with a later render (false): a stroke shows at once (inkPacer).
const startStroke = (e) => {
  if (ui.panel || ui.note) {
    const hadPanel = ui.panel
    setUi({ panel: '', note: '' })
    if (hadPanel) return true
  }
  const x = pageX(e.localX)
  const y = pageY(e.localY)
  if (ui.tool === 'eraser') {
    frameos.remember('erased', [])
    setLive(['eraser', 0, x, y])
    eraseAt(x, y)
    return pacer.down(fast)
  }
  if (pointCount(book.strokes) >= MAX_POINTS) {
    note('This page is full: turn to a new one')
    return true
  }
  const mark = ui.tool === 'mark'
  const stroke = mark
    ? ['h:' + MARKS[ui.mark], Math.round(MARK_WIDTH * unit() * 10) / 10, x, y]
    : [PENS[ui.pen], Math.round(PEN_WIDTHS[ui.width] * unit() * 10) / 10, x, y]
  setLive(stroke)
  // Its dot at once, under the curve that grows from it (with the canvas
  // the next render makes, where there was none).
  if (!canvas) return true
  frameos.draw(canvas, mark ? markEl(stroke) : inkEl(stroke))
  return pacer.down(fast)
}
const moveStroke = (e) => {
  const stroke = liveStroke()
  if (!stroke || !e.buttons) return false
  const at = positions(e)
  if (stroke[0] === 'eraser') {
    // Along the way from the last point, not only at the new one: a quick
    // swipe across a word lifts it too.
    let lx = stroke[2] as number
    let ly = stroke[3] as number
    for (let p = 0; p + 1 < at.length; p += 2) {
      const [x, y] = [at[p], at[p + 1]]
      const steps = Math.min(40, Math.ceil(Math.hypot(x - lx, y - ly) / ((ERASER * unit()) / 2)))
      for (let i = 1; i <= steps; i++) eraseAt(lx + ((x - lx) * i) / steps, ly + ((y - ly) * i) / steps)
      lx = x
      ly = y
    }
    live = ['eraser', 0, lx, ly]
    return pacer.move(fast)
  }
  // Points closer than this to the last one add nothing a finger can see.
  const step = Math.max(0.6, Number(stroke[1]) * 0.15)
  for (let p = 0; p + 1 < at.length; p += 2) addPoint(stroke, at[p], at[p + 1], step)
  return pacer.move(fast)
}
const endStroke = (e) => {
  const stroke = liveStroke()
  if (!stroke) return true
  if (stroke[0] !== 'eraser') {
    const at = positions(e)
    for (let p = 0; p + 1 < at.length; p += 2) addPoint(stroke, at[p], at[p + 1], Math.max(0.6, Number(stroke[1]) * 0.15))
    drawLive(true)
  }
  live = null
  liveDrawn = 0
  frameos.remember('live', null)
  if (stroke[0] === 'eraser') {
    const erased = frameos.recall('erased') || []
    frameos.remember('erased', [])
    if (erased.length) {
      pushUndo({ erased })
      changed()
    }
    return true
  }
  book.strokes.push(stroke)
  pushUndo({ added: 1 })
  // A highlight goes under the ink and the paper's lines: its box again.
  if (isMark(stroke)) repaint(strokeBox(stroke))
  changed()
  return true
}

const undo = () => {
  const ops = frameos.recall('undo') || []
  const op = ops.pop()
  if (!op || !book) return
  frameos.remember('undo', ops)
  let box = null
  if (op.added && book.strokes.length) {
    box = strokeBox(book.strokes.pop())
  } else if (op.erased) {
    // Put them back where they were, the lowest index first.
    const items = op.erased.slice().sort((a, b) => a[0] - b[0])
    for (const [i, stroke] of items) {
      book.strokes.splice(Math.min(i, book.strokes.length), 0, stroke)
      box = unionBox(box, strokeBox(stroke))
    }
  }
  if (box && canvas) {
    repaint(box)
    draws++
  } else if (box) book.gen = (book.gen || 0) + 1
  changed()
}

// What a stroke or an undo changes beside the page, as signals: a stroke
// runs only the components that read them (the page, the bar's undo, save
// and title), not get().
const inked = signal(0) // the page's draws so far: the canvas changed
const canUndo = signal(false)
const unsaved = signal(false)
let draws = 0
const show = () => {
  canUndo.value = (frameos.recall('undo') || []).length > 0
  unsaved.value = !!book.dirty
  inked.value = draws
}
// A handler that changed only what the signals show sets them; one that
// opened or closed something, chose a tool or turned the page sets none, so
// get() runs.
const others = () => [ui.view, ui.tool, ui.pen, ui.mark, ui.width, ui.panel, ui.draft, ui.style, ui.asking, ui.note,
  book && book.name, book && book.page, book && book.pages, book && book.style, book && book.gen].join('|')
const tap = (handler) => (e) => {
  const before = others()
  const shown = handler(e)
  if (book && others() === before) show()
  return shown
}
// A finger on the page redraws the page alone: its one <img> again costs
// less than the get() a handler that sets no signal runs.
const onPage = (handler) => tap((e) => {
  const shown = handler(e)
  draws++
  return shown
})
const onDown = onPage(startStroke)
const onMove = onPage(moveStroke)
const onUp = onPage(endStroke)

// ----------------------------------------------------------------- pieces

const Tool = ({ b, d, on, off, onClick, children }) => (
  <div className={`w-[${b}px] h-[${b}px] shrink-0 flex items-center justify-center rounded-[${z(12)}px] ${on ? T.toolOn : off ? T.toolOff : T.tool}`}
    onClick={onClick}>
    {children || <Icon d={d} className={`w-[${Math.round(b * 0.5)}px] h-[${Math.round(b * 0.5)}px]`} />}
  </div>
)

// The bar. Not memo()'d itself, as a memo()'d component taken back whole
// would keep its pieces from being drawn again alone: the title, undo and
// save read their own signals.
const Title = memo(({ wide, name, page, pages, hcLook }) => (
  <div className="flex-1 flex flex-col min-w-0 px-[4px]" onClick={() => setUi({ panel: ui.panel === 'book' ? '' : 'book', asking: '' })}>
    <span className={`text-[${z(18)}px] font-bold truncate`}>{name}</span>
    {wide ? <span className={`text-[${z(13)}px] truncate opacity-70`}>{`Page ${page + 1} of ${pages}${unsaved.value ? ' · not saved yet' : ''}`}</span> : null}
  </div>
))
const UndoTool = memo(({ b, hcLook }) => <Tool b={b} d={ICONS.undo} off={!canUndo.value} onClick={tap(undo)} />)
const SaveTool = memo(({ b, hcLook }) => (unsaved.value ? (
  <Tool b={b} d={ICONS.save} onClick={() => {
    if (savePage()) note(`Saved ${pageFile(book.name, book.page)}`)
  }} />
) : (
  <Tool b={b} d={ICONS.check} off={true} onClick={() => note(`Page ${book.page + 1} is saved in ${pageFile(book.name, book.page)}`)} />
)))
const Bar = ({ b, ends, lift, wide, titled, name, page, pages, tool, pen, mark, hcLook }) => (
  <div className={`flex items-center gap-[${z(4)}px] h-[${b + z(8) + lift}px] pt-[${lift}px] px-[${ends}px] ${T.bar}`} onPointerDown={() => {}}>
    <Tool b={b} d={ICONS.menu} onClick={() => {
      savePage()
      setUi({ view: 'list', panel: '', asking: '' })
    }} />
    {titled ? <Title wide={wide} name={name} page={page} pages={pages} hcLook={hcLook} /> : <div className="flex-1" />}
    {/* Keys and no touch screen: nothing writes, so no pens. */}
    {keysOnly ? null : <>
    <Tool b={b} on={tool === 'pen'} onClick={() => setUi({ tool: 'pen', panel: tool === 'pen' && ui.panel !== 'pens' ? 'pens' : '' })}>
      <Icon d={ICONS.pencil} className={`w-[${Math.round(b * 0.5)}px] h-[${Math.round(b * 0.5)}px] ${tool === 'pen' || hcLook ? '' : `text-[${PENS[pen] === '#1f2937' ? '#ffffff' : PENS[pen]}]`}`} />
    </Tool>
    <Tool b={b} on={tool === 'mark'} onClick={() => setUi({ tool: 'mark', panel: tool === 'mark' && ui.panel !== 'marks' ? 'marks' : '' })}>
      <Icon d={ICONS.marker} className={`w-[${Math.round(b * 0.5)}px] h-[${Math.round(b * 0.5)}px] ${tool === 'mark' || hcLook ? '' : `text-[${MARKS[mark]}]`}`} />
    </Tool>
    <Tool b={b} d={ICONS.eraser} on={tool === 'eraser'} onClick={() => setUi({ tool: 'eraser', panel: '' })} />
    <UndoTool b={b} hcLook={hcLook} />
    </>}
    <SaveTool b={b} hcLook={hcLook} />
  </div>
)

// The page, drawn again in place when a finger or an undo drew into its
// canvas: what of the live stroke is not in it yet goes in first.
// The page with no canvas: where nothing writes (keys and no touch screen),
// or where the frame had no room for one (frameos.canvas answered null, as a
// 13.3" colour e-paper does beside its panel's own). A picture of it, drawn
// whole at every change, the stroke under the finger with it.
const PagePicture = memo(({ PW, PH, look, touch }) => {
  inked.value
  const going = liveStroke()
  const picture = (
    <svg className={`w-[${PW}px] h-[${PH}px]`} viewBox={`0 0 ${CW} ${CH}`}>
      <rect x="0" y="0" width={CW} height={CH} fill={T.paper} />
      {book.strokes.filter(isMark).map((stroke) => markEl(stroke))}
      {going && isMark(going) ? markEl(going) : null}
      {paperEl(0, 0, CW, CH)}
      {book.strokes.filter((stroke) => !isMark(stroke)).map((stroke) => inkEl(stroke))}
      {going && going[0] !== 'eraser' && !isMark(going) ? inkEl(going) : null}
    </svg>
  )
  if (!touch) return picture
  return (
    <div className={`w-[${PW}px] h-[${PH}px]`} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp}>{picture}</div>
  )
})

const Page = memo(({ PW, PH, src }) => {
  inked.value
  if (liveStroke()) {
    drawLive(false)
    keepLive()
  }
  return <img className={`w-[${PW}px] h-[${PH}px]`} src={src} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} />
})

// Page turning, at the bottom right of the page.
// Where the bar has no room for the title, the page number opens the
// notebook's sheet the title opens.
const Pager = ({ b, page, pages, titled = true }) => (
  <div className={`flex items-center gap-[${z(4)}px] p-[${z(4)}px] rounded-[${z(16)}px] ${T.pill}`} onPointerDown={() => {}}>
    <Tool b={b} d={ICONS.left} off={page === 0} onClick={() => goToPage(page - 1)} />
    {titled ? <span className={`text-[${z(16)}px] font-semibold px-[${z(4)}px]`}>{`${page + 1} / ${pages}`}</span> : (
      <div className={`h-[${b}px] flex items-center text-[${z(16)}px] font-semibold px-[${z(4)}px]`}
        onClick={() => setUi({ panel: ui.panel === 'book' ? '' : 'book', asking: '' })}>{`${page + 1} / ${pages}`}</div>
    )}
    <Tool b={b} d={ICONS.right} off={page >= pages - 1} onClick={() => goToPage(page + 1)} />
    <Tool b={b} d={ICONS.plus} onClick={addPage} />
  </div>
)

// Colors (and the pen's two widths) under the bar.
const Swatches = ({ b, x, list, names, chosen, onPick, widths, top = undefined }) => {
  const sw = Math.round(b * 0.8)
  return (
    <div className={`absolute top-[${top ?? b + z(8) + z(6)}px] left-[${x}px] flex flex-col gap-[${z(10)}px] p-[${z(12)}px] rounded-[${z(16)}px] ${T.panel}`} onPointerDown={() => {}}>
      {hc ? <span className={`text-[${z(14)}px]`}>{widths ? 'Black ink' : 'Highlights: an outlined band'}</span> : (
        <div className="flex gap-[8px]">
          {list.map((color, i) => (
            <div className={`w-[${sw}px] h-[${sw}px] rounded-full bg-[${color}] ${chosen === i ? T.swatchOn : T.swatch}`} onClick={() => onPick(i)} />
          ))}
        </div>
      )}
      {widths ? (
        <div className="flex gap-[8px]">
          {PEN_WIDTHS.map((w, i) => (
            <div className={`h-[${sw}px] px-[${z(12)}px] flex items-center gap-[${z(8)}px] rounded-[${z(12)}px] ${ui.width === i ? T.toolOn : T.tool}`}
              onClick={() => setUi({ width: i, panel: '' })}>
              <div className={`w-[${z(24)}px] h-[${Math.round(w * 1.4)}px] rounded-full ${ui.width === i ? (hc ? 'bg-white' : 'bg-slate-900') : hc ? 'bg-black' : 'bg-white'}`} />
              <span className={`text-[${z(14)}px]`}>{i === 0 ? 'Fine' : 'Bold'}</span>
            </div>
          ))}
        </div>
      ) : null}
      {!hc ? <span className={`text-[${z(14)}px]`}>{names[chosen]}</span> : null}
    </div>
  )
}

// ----------------------------------------------------------------- sheets

const StyleChips = ({ value, onPick }) => (
  <div className="grid grid-cols-4 gap-[8px]">
    {STYLES.map((style) => (
      <div className={`flex items-center justify-center h-[${z(52)}px] rounded-[${z(12)}px] text-[${z(16)}px] ${value === style ? T.chipOn : T.chip}`}
        onClick={() => onPick(style)}>
        {STYLE_NAMES[style]}
      </div>
    ))}
  </div>
)

// The notebook's own sheet: its paper, its dates, deleting this page.
const BookSheet = ({ w }) => {
  const close = () => setUi({ panel: '', asking: '' })
  if (ui.asking === 'page') {
    return (
      <Sheet t={{ ...T, bar: T.sheetBar }} w={w} onClose={close}>
        <SheetBar t={{ ...T, bar: T.sheetBar }} title={`Delete page ${book.page + 1}?`} sub={pageFile(book.name, book.page)} onClose={close} />
        <div className={`flex gap-[${z(12)}px] p-[${z(16)}px]`}>
          <div className="flex-1"><Action t={T} label="Keep it" onClick={() => setUi({ asking: '' })} /></div>
          <div className="flex-1"><Action t={T} kind="danger" d={ICONS.bin} label="Delete" onClick={() => {
            deletePage()
            setUi({ panel: '', asking: '', note: 'Page deleted' })
          }} /></div>
        </div>
      </Sheet>
    )
  }
  return (
    <Sheet t={T} w={w} onClose={close}>
      <SheetBar t={{ ...T, bar: T.sheetBar }} title={book.name} sub={`${book.pages} ${book.pages === 1 ? 'page' : 'pages'} · started ${stamp(book.created || Date.now())}`} onClose={close} />
      <div className={`flex flex-col gap-[${z(12)}px] p-[${z(16)}px]`}>
        <span className={`text-[${z(14)}px] ${T.muted}`}>Paper</span>
        <StyleChips value={book.style} onPick={(style) => {
          book.style = style
          book.dirty = true
          book.gen = (book.gen || 0) + 1
          commit()
        }} />
        <div className={`flex gap-[${z(12)}px]`}>
          <div className="flex-1"><Action t={T} d={ICONS.plus} label="New page" onClick={() => {
            addPage()
            setUi({ panel: '' })
          }} /></div>
          <div className="flex-1"><Action t={T} d={ICONS.bin} label="Delete page…" onClick={() => setUi({ asking: 'page' })} /></div>
        </div>
      </div>
    </Sheet>
  )
}

// A new notebook: its name and its paper.
const NewSheet = ({ w, defaultStyle }) => {
  const close = () => setUi({ panel: '', asking: '' })
  const style = ui.style || defaultStyle
  const create = () => {
    const name = safeName(ui.draft)
    if (!name) {
      note('Give the notebook a name')
      return
    }
    newBook(name, style, PW, PH)
  }
  return (
    <Sheet t={T} w={w} onClose={close}>
      <SheetBar t={{ ...T, bar: T.sheetBar }} title="A new notebook" sub={`Its pages go in ${folder}/`} onClose={close} />
      <div className={`flex flex-col gap-[${z(12)}px] p-[${z(16)}px]`}>
        <NameForm t={T} value={ui.draft} placeholder="Name" label="Start" onChange={(v) => setUi({ draft: v })} onSave={create} />
        <StyleChips value={style} onPick={(pick) => setUi({ style: pick })} />
      </div>
    </Sheet>
  )
}

// Every notebook, newest first, with its pages and when it was written.
const ListView = ({ W, H, defaultStyle, corner, low }) => {
  const found = notebooks()
  const index = readIndex()
  const names = Object.keys(found)
  const dates = {}
  for (const name of names) {
    let when = index[name]?.modified
    if (!when) {
      // No index entry (copied in from elsewhere): the first page's own date.
      const head = readText(pageFile(name, 0), 700) || ''
      const m = /data-modified="([^"]+)"/.exec(head)
      when = m ? Date.parse(m[1]) : 0
    }
    dates[name] = when || 0
  }
  names.sort((a, b) => dates[b] - dates[a] || a.localeCompare(b))
  const w = Math.min(W - 24, z(560))
  const draft = () => `Notes ${stamp(Date.now()).slice(0, 10)}`
  // The header clear of the glass's corners as the page's bar is.
  const lift = low ? Math.ceil(corner * 0.35) : 0
  return (
    <div className={`flex flex-col w-[${W}px] h-[${H}px] ${T.list}`}>
      <div className={`flex items-center gap-[${z(8)}px] h-[${z(64) + lift}px] pt-[${lift}px] px-[${low ? z(16) : Math.max(z(16), Math.ceil(corner * 0.6))}px] ${T.bar}`}>
        <Icon d={ICONS.file} className={`w-[${z(28)}px] h-[${z(28)}px]`} />
        <span className={`flex-1 text-[${z(22)}px] font-bold truncate`}>Notes</span>
        {book ? (
          <div className={`h-[${z(48)}px] px-[${z(14)}px] flex items-center rounded-[${z(12)}px] text-[${z(16)}px] ${T.tool}`} onClick={() => setUi({ view: 'page' })}>
            Back to the page
          </div>
        ) : null}
        <div className={`h-[${z(48)}px] px-[${z(14)}px] flex items-center gap-[${z(6)}px] rounded-[${z(12)}px] text-[${z(16)}px] font-bold ${T.toolOn}`}
          onClick={() => setUi({ panel: 'new', draft: draft(), style: '' })}>
          <Icon d={ICONS.plus} className={`w-[${z(22)}px] h-[${z(22)}px]`} />
          New
        </div>
      </div>
      <div className={`flex-1 overflow-y-auto p-[${z(12)}px] mb-[${Math.ceil(corner * 0.35)}px]`}>
        <div className={`flex flex-col gap-[${z(8)}px] w-[${Math.min(W - z(24), z(720))}px] mx-auto`}>
          {names.length === 0 ? (
            <span className={`p-[${z(12)}px] text-[${z(18)}px] ${T.muted}`}>{`No notebooks in ${folder} yet. New starts one.`}</span>
          ) : null}
          {names.map((name) => (
            <FileRow t={book && book.name === name ? { ...T, row: T.rowOn } : T} d={ICONS.file} name={name}
              sub={`${found[name]} ${found[name] === 1 ? 'page' : 'pages'}${dates[name] ? ` · ${stamp(dates[name])}` : ''}`}
              asking={ui.asking === name}
              onOpen={() => openBook(name)}
              onAsk={() => setUi({ asking: name })}
              onCancel={() => setUi({ asking: '' })}
              onDelete={() => {
                deleteBook(name)
                setUi({ asking: '', note: `Deleted ${name}` })
              }} />
          ))}
        </div>
      </div>
      {ui.note ? (
        <div className={`absolute bottom-[${z(16)}px] left-0 right-0 flex justify-center`}>
          <div className={`px-[${z(16)}px] py-[${z(8)}px] rounded-[${z(12)}px] text-[${z(16)}px] ${T.note}`} onClick={() => setUi({ note: '' })}>{ui.note}</div>
        </div>
      ) : null}
      {ui.panel === 'new' ? <NewSheet w={w} defaultStyle={defaultStyle} /> : null}
    </div>
  )
}

// -------------------------------------------------------------------- get

// A round panel: the page fills the circle, the tools stand on pads along the
// top of the rim, the notebook's name under them, and the page turns along
// the bottom; the list of notebooks and the sheets in the square inside it.
const rimPads = (W, H, pad, items, bottom) => {
  const r = Math.min(W, H) / 2 - 12 - pad / 2
  const step = (pad + 6) / r
  return items.map((item, i) => {
    const a = (i - (items.length - 1) / 2) * step
    const x = Math.round(W / 2 + r * Math.sin(a) - pad / 2)
    const y = Math.round(H / 2 + (bottom ? 1 : -1) * r * Math.cos(a) - pad / 2)
    return (
      <div className={`absolute left-[${x}px] top-[${y}px] w-[${pad}px] h-[${pad}px] flex items-center justify-center rounded-full ${T.bar}`} onPointerDown={() => {}}>{item}</div>
    )
  })
}

function roundGet(app, W, H, b, defaultStyle) {
  const side = Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)
  const square = (child) => (
    <div className={`relative w-[${W}px] h-[${H}px] ${T.list}`}>
      <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px] w-[${side}px] h-[${side}px]`}>{child}</div>
    </div>
  )
  if (!book || ui.view === 'list') {
    if (!book && ui.view !== 'list') ui.view = 'list'
    return square(<ListView W={side} H={side} defaultStyle={defaultStyle} />)
  }
  k = Math.max(1, Math.min(4, app.frame.scale || 1))
  if (PW * k * PH * k > 4096 * 4096) k = 1
  CW = Math.round(PW * k)
  CH = Math.round(PH * k)
  fitView()
  canvas = frameos.canvas('page', CW, CH, T.paper)
  const look = [hc, book.name, book.page, book.style, CW, CH, book.w, book.h, book.gen].join('|')
  if (canvas && (canvas.fresh || frameos.recall('look') !== look)) {
    paintAll()
    frameos.remember('look', look)
    liveDrawn = 0
  }
  show()
  const pad = b + 6
  const tool = ui.tool
  const tools = rimPads(W, H, pad, [
    <Tool b={b} d={ICONS.menu} onClick={() => {
      savePage()
      setUi({ view: 'list', panel: '', asking: '' })
    }} />,
    <Tool b={b} on={tool === 'pen'} onClick={() => setUi({ tool: 'pen', panel: tool === 'pen' && ui.panel !== 'pens' ? 'pens' : '' })}>
      <Icon d={ICONS.pencil} className={`w-[${Math.round(b * 0.5)}px] h-[${Math.round(b * 0.5)}px] ${tool === 'pen' || hc ? '' : `text-[${PENS[ui.pen] === '#1f2937' ? '#ffffff' : PENS[ui.pen]}]`}`} />
    </Tool>,
    <Tool b={b} on={tool === 'mark'} onClick={() => setUi({ tool: 'mark', panel: tool === 'mark' && ui.panel !== 'marks' ? 'marks' : '' })}>
      <Icon d={ICONS.marker} className={`w-[${Math.round(b * 0.5)}px] h-[${Math.round(b * 0.5)}px] ${tool === 'mark' || hc ? '' : `text-[${MARKS[ui.mark]}]`}`} />
    </Tool>,
    <Tool b={b} d={ICONS.eraser} on={tool === 'eraser'} onClick={() => setUi({ tool: 'eraser', panel: '' })} />,
    <UndoTool b={b} hcLook={hc} />,
    <SaveTool b={b} hcLook={hc} />,
  ], false)
  const turns = rimPads(W, H, pad, [
    <Tool b={b} d={ICONS.left} off={book.page === 0} onClick={() => goToPage(book.page - 1)} />,
    <span className={`text-[${z(15)}px] font-semibold`}>{`${book.page + 1}/${book.pages}`}</span>,
    <Tool b={b} d={ICONS.right} off={book.page >= book.pages - 1} onClick={() => goToPage(book.page + 1)} />,
    <Tool b={b} d={ICONS.plus} onClick={addPage} />,
  ], true)
  const below = Math.round(12 + pad * 1.9)
  const swatchW = 4 * Math.round(b * 0.8) + 3 * 8 + 2 * z(12)
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${T.page}`}>
      {canvas ? <Page PW={PW} PH={PH} src={canvas} />
        : <PagePicture PW={PW} PH={PH} look={`${look}|${book.strokes.length}`} touch={true} />}
      {tools}
      <div className={`absolute left-0 top-[${below}px] w-[${W}px] flex justify-center`}>
        <div className={`px-[${z(12)}px] py-[${z(2)}px] rounded-full ${T.bar}`} onPointerDown={() => {}}
          onClick={() => setUi({ panel: ui.panel === 'book' ? '' : 'book', asking: '' })}>
          <span className={`text-[${z(15)}px] font-bold`}>{book.name}</span>
        </div>
      </div>
      {turns}
      {ui.panel === 'pens' ? (
        <Swatches b={b} x={Math.round((W - swatchW) / 2)} top={below + z(34)} list={PENS} names={PEN_NAMES} chosen={ui.pen} widths={true}
          onPick={(i) => setUi({ pen: i, tool: 'pen', panel: '' })} />
      ) : null}
      {ui.panel === 'marks' ? (
        <Swatches b={b} x={Math.round((W - swatchW) / 2)} top={below + z(34)} list={MARKS} names={MARK_NAMES} chosen={ui.mark} widths={false}
          onPick={(i) => setUi({ mark: i, tool: 'mark', panel: '' })} />
      ) : null}
      {ui.note && !ui.panel ? (
        <div className={`absolute top-[${below + z(34)}px] left-0 right-0 flex justify-center`}>
          <div className={`px-[${z(16)}px] py-[${z(8)}px] rounded-[${z(12)}px] text-[${z(16)}px] max-w-[${side}px] ${T.note}`}
            onPointerDown={() => {}} onClick={() => setUi({ note: '' })}>{ui.note}</div>
        </div>
      ) : null}
      {ui.panel === 'book' ? <BookSheet w={side} /> : null}
    </div>
  )
}

export function get(app, context) {
  const W = Math.round(context.imageWidth ?? app.frame.width)
  const H = Math.round(context.imageHeight ?? app.frame.height)
  hc = highContrast(app)
  T = hc ? THEMES.high : app.frame.paper === true && app.frame.color !== false ? THEMES.ink : THEMES.color
  // Before 2026.11.10 the runtime said a slow panel as `paper`.
  fast = app.frame.fast ?? !app.frame.paper
  // Sized for a finger at 480 px of the shorter side: on a bigger screen the
  // frame's render scale makes it larger (automatic: 2 on a 10" e-paper), so
  // the scene grows no larger by itself. A screen under 320 px (or a round
  // one's square inside the circle) gets the sheets and the bar a little
  // smaller, so they fit.
  // A panel twice that or more at render scale 1 (a 13.3" colour e-paper,
  // 1200x1600) is drawn twice as large here, or its bar is a strip.
  const inner = context.round === true ? Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2) : Math.min(W, H)
  const big = inner >= 960 ? 2 : 1
  setZoom(big > 1 ? big : Math.max(0.7, Math.min(1, inner / 320)))
  keysOnly = noGlass(app)
  folder = safeFolder(app.state.folder, 'Notes')
  const defaultStyle = STYLES.includes(app.state.paper) ? app.state.paper : 'lined'
  book = loadBook(app)
  ui = loadUi()
  live = live || frameos.recall('live') || null

  // The bar's buttons as on a 480 px screen at most: a bigger one is made
  // larger by the frame's render scale. A narrow screen (a watch, a 2.8"
  // panel) has no room for the title beside six buttons: there the bar is
  // the buttons, as big as fit, and the page number opens what the title
  // does.
  const b0 = Math.max(44, Math.min(50 * big, Math.round(Math.min(W, H) * 0.105)))
  const tools = keysOnly ? 2 : 6
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the bar's ends in, the buttons
  // as small as 44 px before the title gives up its room. Where that leaves
  // no room for even the smallest buttons (a watch), they are the smallest,
  // in the middle, and lower in the bar, under the corners.
  const corner = context.round === true ? 0 : context.cornerRadius || 0
  let ends = Math.max(z(6), Math.ceil(corner * 0.6))
  const low = corner > 0 && tools * 32 + tools * z(4) + 2 * ends > W
  const bt = corner > 0 ? Math.max(44, Math.min(b0, Math.floor((W - 2 * ends - tools * z(4) - 100) / tools))) : b0
  const titled = tools * bt + tools * z(4) + 2 * ends + 60 <= W
  const b = low ? 32 : titled ? bt : Math.max(32, Math.min(b0, Math.floor((W - 2 * ends - tools * z(4)) / tools)))
  if (low) ends = Math.floor((W - tools * b - (tools - 1) * z(4)) / 2)
  const lift = low ? Math.ceil(corner * 0.35) : 0
  const barH = b + z(8) + lift
  PW = W
  PH = context.round === true ? H : H - barH

  // The first time, with no notebook anywhere: a page to write on at once,
  // in state only until something is written on it.
  if (!book && !ui.view && Object.keys(notebooks()).length === 0) {
    book = { name: 'My notes', style: defaultStyle, w: PW, h: PH, page: 0, pages: 1, strokes: [], dirty: false, created: Date.now(), modified: Date.now(), gen: 1 }
    commit()
  }
  if (context.round === true) {
    return roundGet(app, W, H, b, defaultStyle)
  }
  if (!book || ui.view === 'list') {
    if (!book && ui.view !== 'list') ui.view = 'list'
    return <ListView W={W} H={H} defaultStyle={defaultStyle} corner={corner} low={low} />
  }

  k = Math.max(1, Math.min(4, app.frame.scale || 1))
  if (PW * k * PH * k > 4096 * 4096) k = 1
  CW = Math.round(PW * k)
  CH = Math.round(PH * k)
  fitView()
  const look = [hc, book.name, book.page, book.style, CW, CH, book.w, book.h, book.gen].join('|')
  canvas = keysOnly && !live ? null : frameos.canvas('page', CW, CH, T.paper)
  if (canvas && (canvas.fresh || frameos.recall('look') !== look)) {
    paintAll()
    frameos.remember('look', look)
    liveDrawn = 0 // a stroke going on goes in again whole
  }

  const wide = W >= 560
  show()
  const swatchX = Math.max(8, W - z(6) - b * 5 - z(4) * 4 - z(12) * 2 - Math.round(b * 0.8) * 4 - 24)
  return (
    <div className={`flex flex-col w-[${W}px] h-[${H}px] ${T.page}`}>
      <Bar b={b} ends={ends} lift={lift} wide={wide} titled={titled} name={book.name} page={book.page} pages={book.pages} tool={ui.tool} pen={ui.pen} mark={ui.mark} hcLook={hc} />
      {canvas ? <Page PW={PW} PH={PH} src={canvas} />
        : <PagePicture PW={PW} PH={PH} look={`${look}|${book.strokes.length}`} touch={!keysOnly} />}
      {keysOnly && !book.strokes.length && !ui.panel && !ui.note ? (
        <div className={`absolute left-0 right-0 top-[${barH}px] bottom-[${Math.max(z(10), Math.ceil(corner * 0.35)) + Math.round(b0 * 0.85) + z(8)}px] flex items-center justify-center p-[${z(16)}px]`}>
          <div className={`max-w-[${Math.round(W * 0.8)}px] px-[${z(14)}px] py-[${z(8)}px] rounded-[${z(12)}px] text-center text-[${z(18)}px] ${T.note}`}>
            No touch screen here to write with: the keys turn the pages and open notebooks
          </div>
        </div>
      ) : null}
      <div className={`absolute right-[${Math.max(z(10), Math.ceil(corner * 0.35))}px] bottom-[${Math.max(z(10), Math.ceil(corner * 0.35))}px]`}>
        <Pager b={Math.round(b0 * 0.85)} page={book.page} pages={book.pages} titled={titled} />
      </div>
      {ui.panel === 'pens' ? (
        <Swatches b={b} x={swatchX} top={barH + z(6)} list={PENS} names={PEN_NAMES} chosen={ui.pen} widths={true}
          onPick={(i) => setUi({ pen: i, tool: 'pen', panel: '' })} />
      ) : null}
      {ui.panel === 'marks' ? (
        <Swatches b={b} x={swatchX} top={barH + z(6)} list={MARKS} names={MARK_NAMES} chosen={ui.mark} widths={false}
          onPick={(i) => setUi({ mark: i, tool: 'mark', panel: '' })} />
      ) : null}
      {ui.note && !ui.panel ? (
        <div className={`absolute top-[${barH + z(10)}px] left-0 right-0 flex justify-center`}>
          <div className={`px-[${z(16)}px] py-[${z(8)}px] rounded-[${z(12)}px] text-[${z(16)}px] max-w-[${Math.round(W * 0.8)}px] ${T.note}`}
            onPointerDown={() => {}} onClick={() => setUi({ note: '' })}>{ui.note}</div>
        </div>
      ) : null}
      {ui.panel === 'book' ? <BookSheet w={Math.min(W - 24, z(560))} /> : null}
    </div>
  )
}

// The frame's Back leaves what is open, as its own button does: a sheet or a
// colour panel closes, a question is not asked, the notebooks' list goes back
// to the page. On the page, back and forward turn the pages (a swipe in from
// the edge on a touch screen, or the frame's buttons); Back on the first page
// is the frame's. Ctrl+Z undoes on a keyboard.
export function onEvent(app, context) {
  if (!book) book = loadBook(app)
  if (!ui) ui = loadUi()
  if (context.event === 'back') {
    if (ui.panel || ui.asking) {
      setUi({ panel: '', asking: '' })
      return true
    }
    if (ui.view === 'list') {
      if (!book) return false
      setUi({ view: 'page' })
      return true
    }
    if (!book || book.page <= 0) return false
    goToPage(book.page - 1)
    return true
  }
  if (!book || ui.view === 'list') return false
  if (context.event === 'forward') {
    if (book.page >= book.pages - 1) return false
    goToPage(book.page + 1)
    return true
  }
  if (context.event === 'keyDown' && context.payload?.ctrl && String(context.payload?.key || '').toLowerCase() === 'z') {
    undo()
    return true
  }
  return false
}
