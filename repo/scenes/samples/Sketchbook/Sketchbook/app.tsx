// @name Sketchbook
// @background #fbf8f1
// @refresh 3600
// A sketchbook for a touch screen. Draw with a finger: pens in a calm
// palette, four brush sizes, an eraser, undo and redo. Drawings are saved as
// SVG files in the assets folder ("Drawings" by default), opened again from
// there, and can be drawn over a picture from the assets folder. The tools
// fold away into a corner to give the drawing the whole screen.
//
// How it draws: the page is a canvas (frameos.canvas) the size of the
// screen. A stroke keeps every point the finger passes, and is drawn into it
// once, as one smooth curve through them (ink.ts), a piece at a time while
// the finger moves, as fast as the panel goes: every move on an LCD, and on
// e-paper one partial update after another, each with all the finger drew
// while the one before was on the glass (a move that waited brings the
// positions it stood for, so the curve keeps them all). The frame repaints
// only the piece drawn, so e-paper updates only the pixels it changed. The drawing itself is
// kept as strokes in the scene's state (the `drawing` field, on disk), and
// drawn again into a fresh canvas (a new interpreter, another look). Undo
// puts back the box the last stroke covered: paper, picture and the strokes
// that cross it, clipped to the box, so it costs what is there, not the
// whole drawing.
//
// A frame with keys and no touch screen draws nothing: there the page is a
// picture of the drawing, with no canvas, and the keys reach the tools and
// the menu, which opens drawings and pictures. So is a frame with no room
// for the canvas, where the picture is drawn whole at every change.
import { Icon, ICONS, Sheet, SheetBar, Action, FileRow, NameForm, setZoom, z } from './ui'
import {
  safeName, safeFolder, listFiles, listFolder, writeText, readText, svgRoot, svgElements, svgTitle,
  numbers, pathRuns, hexColor, xml, baseName, stripExt,
} from './files'
import {
  strokeBox, unionBox, boxesMeet, capsuleStrips, mergeStrips, pointCount, inkPiece, inkPath, inkPoints, addPoint, inkPacer,
} from './ink'

// Pens: calm, deep tones and white (to draw over a picture). High contrast
// draws black, and white as an eraser that also works over a picture.
const PENS = ['#262626', '#1e3a8a', '#0284c7', '#0f766e', '#4d7c0f', '#ca8a04', '#c2410c', '#be123c', '#7e22ce', '#ffffff']
const PEN_NAMES = ['Charcoal', 'Navy', 'Sky', 'Teal', 'Forest', 'Ochre', 'Terracotta', 'Crimson', 'Plum', 'White']
const HC_PENS = ['#000000', '#ffffff']
const SIZES = [3, 6, 12, 24] // brush widths at 480 px of the drawing's shorter side
const SIZE_NAMES = ['Fine', 'Medium', 'Bold', 'Marker']
const MAX_POINTS = 5000 // a drawing's points, kept in state and drawn again into a fresh canvas
const IMAGES = ['.png', '.jpg', '.jpeg']

// High contrast where the panel shows no color (black and white, greys), or
// when the scene's Contrast setting asks for it.
const highContrast = (app) => {
  const mode = app.state.contrast || 'auto'
  return mode === 'high' || (mode === 'auto' && app.frame.color === false)
}

const THEMES = {
  color: {
    desk: '#cbd5e1',
    rail: 'bg-slate-800 text-white rounded-2xl',
    tool: 'text-white active:bg-white/20',
    toolOn: 'bg-amber-300 text-slate-900',
    toolOff: 'text-slate-500',
    panel: 'bg-slate-800 text-white rounded-2xl',
    swatch: 'border-2 border-white/30',
    swatchOn: 'border-4 border-amber-300',
    sizeOn: 'bg-amber-300 text-slate-900',
    size: 'bg-white/10 text-white',
    cover: 'bg-slate-900/40',
    sheet: 'bg-white text-slate-800',
    bar: 'bg-slate-100',
    ghost: 'active:bg-slate-200',
    muted: 'text-slate-500',
    button: 'bg-slate-100 text-slate-800 active:bg-slate-200',
    primary: 'bg-slate-800 text-white active:bg-slate-700',
    danger: 'bg-rose-700 text-white active:bg-rose-800',
    row: 'bg-slate-50 active:bg-slate-100',
    field: 'bg-slate-100 focus:bg-sky-50',
    accentText: 'text-amber-600',
    note: 'bg-slate-800 text-white',
    hint: 'text-slate-400',
    dot: 'bg-amber-300',
  },
  high: {
    desk: '#ffffff',
    rail: 'bg-white text-black border-2 border-black rounded-2xl',
    tool: 'text-black',
    toolOn: 'bg-black text-white',
    toolOff: 'text-black',
    panel: 'bg-white text-black border-2 border-black rounded-2xl',
    swatch: 'border-2 border-black',
    swatchOn: 'border-4 border-black',
    sizeOn: 'bg-black text-white',
    size: 'bg-white text-black border-2 border-black',
    cover: '',
    sheet: 'bg-white text-black border-4 border-black',
    bar: 'bg-white border-b-2 border-black',
    ghost: '',
    muted: 'text-black',
    button: 'bg-white text-black border-2 border-black',
    primary: 'bg-black text-white',
    danger: 'bg-black text-white',
    row: 'bg-white border-2 border-black',
    field: 'bg-white border-2 border-black',
    accentText: 'text-black',
    note: 'bg-black text-white',
    hint: 'text-black',
    dot: 'bg-black',
  },
}

// Colour e-paper (a Spectra's six inks): a white desk and paper, the rail and
// the words in black: pale tints dither to speckle there.
THEMES.ink = {
  ...THEMES.color,
  desk: '#ffffff',
  rail: 'bg-black text-white rounded-2xl',
  panel: 'bg-black text-white rounded-2xl',
  note: 'bg-black text-white',
  hint: 'text-black',
}

// ------------------------------------------------------------------ state

// The drawing, in the scene's state (`drawing`, private, on disk): its
// file name ('' before it is saved), its size in its own units, the
// picture under it, the strokes ([color, width, x0, y0, ...], color '' for
// the eraser), a revision count and the revision last saved. `gen` changes
// when the whole drawing does (opened, cleared, a new picture), which the
// canvas notices and draws it again.
let doc = null
const blank = (w, h) => ({ name: '', w, h, bg: '', strokes: [], rev: 0, saved: 0, gen: 0 })
const loadDoc = (app, w, h) => {
  const kept = app.state.drawing
  if (kept && typeof kept === 'object' && Array.isArray(kept.strokes) && kept.w > 0 && kept.h > 0) return kept
  return blank(w, h)
}
const commit = () => frameos.setState('drawing', doc)
const changed = () => {
  doc.rev = (doc.rev || 0) + 1
  commit()
}

// The tools and what is open: the app's own, between renders.
let ui = null
const UI_DEFAULTS = { panel: '', tool: 'pen', pen: 0, size: -1, collapsed: false, browse: '', draft: '', asking: '', note: '' }
const loadUi = () => Object.assign({}, UI_DEFAULTS, frameos.recall('ui') || {})
const setUi = (patch) => {
  Object.assign(ui, patch)
  frameos.remember('ui', ui)
}
// Redo: strokes Undo took back, until the next stroke.
const redoStack = () => frameos.recall('redo') || []

// Settings, read once per render.
let paper = '#fbf8f1'
let folder = 'Drawings'
let hc = false
let T = THEMES.color
let fast = true // the panel shows a change at once (an LCD): app.frame.fast
let keysOnly = false // no touch screen: noGlass()
let big = 1 // 2 on a panel of 960 px or more at render scale 1

// A frame with keys and no glass to touch: an ESP32 whose event map (the
// frame's, the button standard's) binds no edge swipe, which every touch
// preset's does.
const noGlass = (app) => {
  const map = app.frame.eventMap
  return app.frame.embedded === true && Array.isArray(map) && map.length > 0 &&
    !map.some((rule) => rule && rule.event === 'edgeSwipe')
}

// ------------------------------------------------------------------ view

// The canvas is the screen, W x H in the UI's pixels and k times that in
// its own (render scale). The drawing sits in it at scale s, centered.
let W = 800
let H = 480
// A round panel (context.round): the tools along the rim, the sheets in the
// square inside the circle.
let roundGlass = false
// Glass with its corners cut off (context.cornerRadius, docs/scene-guide.md
// "Rounded corners"): the rail, the pens and the sheets keep clear of them.
let corner = 0
let k = 1
let CW = 800
let CH = 480
let s = 1
let ox = 0
let oy = 0
let canvas = null
let picture = null // { path, ref } the background picture, kept while the interpreter lives

const fitView = () => {
  s = Math.min(W / doc.w, H / doc.h)
  ox = (W - doc.w * s) / 2
  oy = (H - doc.h * s) / 2
}
// Drawing units to canvas pixels.
const cs = () => s * k
const px = (v, o) => v * s * k + o * k
const mx = (v) => px(v, ox)
const my = (v) => px(v, oy)
const docX = (x) => Math.round(((x - ox) / s) * 2) / 2
const docY = (y) => Math.round(((y - oy) / s) * 2) / 2
const unit = () => Math.min(doc.w, doc.h) / 480

const inkOf = (color) => {
  if (!color) return paperColor()
  if (hc) return color.toLowerCase() === '#ffffff' ? '#ffffff' : '#000000'
  return color
}
const paperColor = () => (hc ? '#ffffff' : paper)
const pens = () => (hc ? HC_PENS : PENS)
const brushWidth = () => SIZES[ui.size] * unit()
const eraserWidth = () => (SIZES[ui.size] * 2 + 10) * unit()

// The background picture, decoded once at the drawing's size in the canvas.
const backgroundRef = () => {
  if (!doc.bg) return null
  if (picture && picture.path === doc.bg && picture.w === CW && picture.h === CH) return picture.ref
  if (picture) frameos.releaseImage(picture.ref)
  const ref = frameos.loadAssetImage(doc.bg, {
    keep: true,
    width: Math.max(1, Math.round(doc.w * cs())),
    height: Math.max(1, Math.round(doc.h * cs())),
    fit: 'cover',
  })
  picture = ref ? { path: doc.bg, ref, w: CW, h: CH } : null
  if (!ref) note(`The picture ${doc.bg} could not be opened`)
  return ref
}
const PictureEl = ({ bgRef }) => (
  <image href={bgRef} x={px(0, ox)} y={px(0, oy)} width={Math.round(doc.w * cs())} height={Math.round(doc.h * cs())}
    preserveAspectRatio="none" />
)

// One stroke as SVG in canvas pixels. The eraser paints the paper, or over
// a picture puts the picture back, strip by strip along its band.
const strokeEl = (stroke, bgRef) => {
  const color = stroke[0]
  const width = Number(stroke[1]) * cs()
  if (!color && bgRef) {
    let strips = []
    const step = Math.max(2, Math.round(width / 6))
    const last = stroke.length - 2
    for (let i = 2; i <= last; i += 2) {
      const j = i + 2 <= last ? i + 2 : i
      if (i === j && i > 2) break
      const a = [px(stroke[i], ox), px(stroke[i + 1], oy), px(stroke[j], ox), px(stroke[j + 1], oy)]
      for (const r of capsuleStrips(a[0], a[1], a[2], a[3], width / 2, step)) strips.push(r)
    }
    strips = mergeStrips(strips)
    return (
      <g>
        {strips.map(([x, y, w, h]) => (
          <svg x={x} y={y} width={w} height={h} viewBox={`${x} ${y} ${w} ${h}`}>
            <rect x={x} y={y} width={w} height={h} fill={paperColor()} />
            <PictureEl bgRef={bgRef} />
          </svg>
        ))}
      </g>
    )
  }
  const ink = inkOf(color)
  if (stroke.length <= 4) {
    return <circle cx={px(stroke[2], ox)} cy={px(stroke[3], oy)} r={width / 2} fill={ink} />
  }
  return inkEl(inkPath(stroke, mx, my), ink, width)
}
const inkEl = (d, ink, width) => (
  <path d={d} fill="none" stroke={ink} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />
)

// The whole drawing into the canvas: the desk, the paper, the picture, the
// strokes (a few dozen to a draw call).
const paintAll = () => {
  frameos.clear(canvas, T.desk)
  frameos.draw(canvas, <rect x={px(0, ox)} y={px(0, oy)} width={doc.w * cs()} height={doc.h * cs()} fill={paperColor()} />)
  const bgRef = backgroundRef()
  if (bgRef) frameos.draw(canvas, <PictureEl bgRef={bgRef} />)
  // Pen strokes a few dozen to a draw call; an eraser over a picture alone
  // (it is many small clips), so no call holds a big tree.
  let batch = []
  const flush = () => {
    if (batch.length) frameos.draw(canvas, <g>{batch}</g>)
    batch = []
  }
  for (const stroke of doc.strokes) {
    if (!stroke[0] && bgRef) {
      flush()
      frameos.draw(canvas, strokeEl(stroke, bgRef))
    } else {
      batch.push(strokeEl(stroke, bgRef))
      if (batch.length >= 40) flush()
    }
  }
  flush()
}

// One box of the drawing (its units) again: what is there, clipped to it.
const repaint = (box) => {
  const x0 = Math.max(0, Math.floor(px(box[0], ox)) - 1)
  const y0 = Math.max(0, Math.floor(px(box[1], oy)) - 1)
  const x1 = Math.min(CW, Math.ceil(px(box[2], ox)) + 1)
  const y1 = Math.min(CH, Math.ceil(px(box[3], oy)) + 1)
  if (x1 <= x0 || y1 <= y0) return
  const bgRef = backgroundRef()
  const inside = doc.strokes.filter((stroke) => boxesMeet(strokeBox(stroke), box))
  frameos.draw(canvas, (
    <g>
      <svg x={x0} y={y0} width={x1 - x0} height={y1 - y0} viewBox={`${x0} ${y0} ${x1 - x0} ${y1 - y0}`}>
        <rect x={x0} y={y0} width={x1 - x0} height={y1 - y0} fill={T.desk} />
        <rect x={px(0, ox)} y={px(0, oy)} width={doc.w * cs()} height={doc.h * cs()} fill={paperColor()} />
        {bgRef ? <PictureEl bgRef={bgRef} /> : null}
        {inside.map((stroke) => strokeEl(stroke, bgRef))}
      </svg>
    </g>
  ))
}

// ---------------------------------------------------------------- actions

const note = (text) => setUi({ note: text })

const undo = () => {
  if (!doc.strokes.length) return
  const stroke = doc.strokes.pop()
  const redo = redoStack()
  redo.push(stroke)
  frameos.remember('redo', redo.slice(-60))
  if (canvas) {
    repaint(strokeBox(stroke))
    draws++
  } else doc.gen = (Number(doc.gen) || 0) + 1 // no canvas here: the next render draws it all
  changed()
}
const redo = () => {
  const redo = redoStack()
  if (!redo.length) return
  const stroke = redo.pop()
  frameos.remember('redo', redo)
  doc.strokes.push(stroke)
  if (canvas) {
    frameos.draw(canvas, strokeEl(stroke, backgroundRef()))
    draws++
  } else doc.gen = (Number(doc.gen) || 0) + 1
  changed()
}
// Something that changes the whole drawing: the canvas draws it again.
const replaced = (next) => {
  next.gen = (Number(doc.gen) || 0) + 1
  doc = next
  frameos.remember('redo', [])
  commit()
}

// The live stroke, while a finger is down. Every point it passes is kept: a
// move that came while the frame was busy brings the ones it stood for
// (e.points). What of it the frame has not shown yet is drawn into the canvas
// when it does (drawLive, from the page's render): at every picture, as fast
// as the panel goes (inkPacer), and the rest when the finger lifts. Kept with remember now and then, so a new interpreter
// between two renders goes on with it.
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
  if (live && Date.now() - liveKeptAt > 500) {
    liveKeptAt = Date.now()
    frameos.remember('live', live)
  }
}
// Points closer than this to the last one add nothing a finger can see.
const stepOf = (stroke) => Math.max(0.75, Number(stroke[1]) * 0.12)
// The event's own position and the ones a coalesced move stood for.
const takePoints = (stroke, e) => {
  const step = stepOf(stroke)
  const passed = Array.isArray(e.points) ? e.points : []
  for (let i = 0; i + 1 < passed.length; i += 2) addPoint(stroke, docX(passed[i]), docY(passed[i + 1]), step)
  if (Number.isFinite(e.localX) && Number.isFinite(e.localY)) addPoint(stroke, docX(e.localX), docY(e.localY), step)
}
// What of the live stroke the canvas does not hold yet, into it: smooth ink,
// or an eraser over a picture as the picture's strips along its segments.
const drawLive = (final) => {
  const stroke = live
  if (!stroke || !canvas) return
  const n = (stroke.length - 2) / 2
  if (!stroke[0] && backgroundRef()) {
    if (n - 1 > liveDrawn) {
      frameos.draw(canvas, strokeEl([stroke[0], stroke[1], ...stroke.slice(2 + 2 * liveDrawn)], backgroundRef()))
      liveDrawn = n - 1
    }
    return
  }
  const piece = inkPiece(stroke, liveDrawn, final, mx, my)
  if (piece.d) frameos.draw(canvas, inkEl(piece.d, inkOf(stroke[0]), Number(stroke[1]) * cs()))
  liveDrawn = piece.drawn
}

// What a stroke, Undo or Redo changes beside the page, as signals: a stroke
// runs only the components that read them (the page, the rail's undo, redo
// and menu), not get().
const inked = signal(0) // the page's draws so far: the canvas changed
const canUndo = signal(false)
const canRedo = signal(false)
const dirty = signal(false)
let draws = 0
const show = () => {
  canUndo.value = doc.strokes.length > 0
  canRedo.value = redoStack().length > 0
  dirty.value = doc.rev !== doc.saved && doc.strokes.length > 0
  inked.value = draws
}
// A handler that changed only what the signals show sets them; one that
// opened or closed something, chose a tool or brought the hint back or away
// sets none, so get() runs.
const blankPage = () => !doc.strokes.length && !doc.bg && !live
const others = () => [ui.panel, ui.note, ui.asking, ui.draft, ui.browse, ui.collapsed, ui.tool, ui.pen, ui.size,
  doc.name, doc.w, doc.h, doc.bg, doc.gen, blankPage()].join('|')
const tap = (handler) => (e) => {
  const before = others()
  const shown = handler(e)
  if (others() === before) show()
  return shown
}

// A handler on the page says whether the frame shows what it did now
// (true) or with a later render (false): a stroke shows at once (inkPacer).
const startStroke = (e) => {
  if (ui.panel || ui.note) {
    const hadPanel = ui.panel
    setUi({ panel: '', note: '' })
    if (hadPanel) return true
  }
  if (pointCount(doc.strokes) >= MAX_POINTS) {
    note('This drawing is full: save it and start a new one')
    return true
  }
  const x = docX(e.localX)
  const y = docY(e.localY)
  const eraser = ui.tool === 'eraser'
  const stroke = [eraser ? '' : pens()[ui.pen] || pens()[0], Math.round((eraser ? eraserWidth() : brushWidth()) * 10) / 10, x, y]
  setLive(stroke)
  // Its dot at once, under the curve that grows from it (with the canvas
  // the next render makes, where there was none).
  if (!canvas) return true
  frameos.draw(canvas, strokeEl(stroke, eraser ? backgroundRef() : null))
  return pacer.down(fast)
}
const moveStroke = (e) => {
  const stroke = liveStroke()
  if (!stroke || !e.buttons) return false
  takePoints(stroke, e)
  return pacer.move(fast)
}
const endStroke = (e) => {
  const stroke = liveStroke()
  if (!stroke) return true
  takePoints(stroke, e)
  drawLive(true)
  live = null
  liveDrawn = 0
  frameos.remember('live', null)
  doc.strokes.push(stroke)
  frameos.remember('redo', [])
  changed()
  return true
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

// ----------------------------------------------------------------- files

const pathOf = (name) => `${folder}/${name}.svg`

// The drawing as an SVG file: a plain picture anywhere (one polyline per
// stroke, round caps and joins), with what the sketchbook needs to open it
// again in data- attributes: the paper, the picture under it, the eraser.
const svgText = (name) => {
  const pc = paper
  const lines = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${doc.w}" height="${doc.h}" viewBox="0 0 ${doc.w} ${doc.h}"` +
      ` data-frameos="sketchbook" data-paper="${pc}"${doc.bg ? ` data-background="${xml(doc.bg)}"` : ''}>`,
    `<title>${xml(name)}</title>`,
    `<desc>Drawn in the FrameOS Sketchbook${doc.bg ? ` over the picture ${xml(doc.bg)} (assets folder)` : ''}.</desc>`,
    `<rect width="${doc.w}" height="${doc.h}" fill="${pc}"/>`,
  ]
  for (const stroke of doc.strokes) {
    const color = stroke[0] || pc
    const tool = stroke[0] ? '' : ' data-tool="eraser"'
    if (stroke.length <= 4) {
      lines.push(`<circle cx="${stroke[2]}" cy="${stroke[3]}" r="${Number(stroke[1]) / 2}" fill="${color}"${tool}/>`)
    } else {
      // The curve as drawn; data-ink says its points are the path's own
      // (ink.ts inkPoints), so it opens again exactly.
      lines.push(`<path d="${inkPath(stroke)}" fill="none" stroke="${color}" stroke-width="${stroke[1]}"` +
        ` stroke-linecap="round" stroke-linejoin="round" data-ink="smooth"${tool}/>`)
    }
  }
  lines.push('</svg>')
  return lines.join('\n') + '\n'
}

// An SVG file back into strokes: ours exactly, and the lines, polylines,
// simple paths and dots of others as strokes. What it does not know (fills,
// text, transforms) it leaves out.
const parseDrawing = (text) => {
  const root = svgRoot(text || '')
  if (!root) return null
  const strokes = []
  const q = (v) => Math.round(v * 2) / 2
  for (const [tag, a] of svgElements(text, ['polyline', 'polygon', 'line', 'path', 'circle'])) {
    const eraser = a['data-tool'] === 'eraser'
    if (tag === 'circle') {
      const fill = hexColor(a.fill)
      const r = parseFloat(a.r)
      if ((fill || eraser) && r > 0) strokes.push([eraser ? '' : fill, q(r * 2), q(parseFloat(a.cx || '0') - root.x), q(parseFloat(a.cy || '0') - root.y)])
      continue
    }
    const color = eraser ? '' : hexColor(a.stroke)
    if (!color && !eraser) continue
    const width = q(parseFloat(a['stroke-width']) || 1)
    let runs = []
    if (tag === 'line') runs = [[a.x1, a.y1, a.x2, a.y2].map((v) => parseFloat(v || '0'))]
    else if (tag === 'path' && a['data-ink'] === 'smooth') runs = [inkPoints(a.d)]
    else if (tag === 'path') runs = pathRuns(a.d)
    else {
      const pts = numbers(a.points)
      if (tag === 'polygon' && pts.length >= 4) pts.push(pts[0], pts[1])
      runs = [pts]
    }
    for (const run of runs) {
      if (run.length < 2) continue
      const stroke = [color, width]
      for (let i = 0; i + 1 < run.length; i += 2) stroke.push(q(run[i] - root.x), q(run[i + 1] - root.y))
      strokes.push(stroke)
    }
  }
  return { w: root.w, h: root.h, bg: root.attrs['data-background'] || '', title: svgTitle(text), strokes }
}

const save = (name) => {
  const ok = writeText(pathOf(name), svgText(name))
  if (!ok) {
    note('Could not save: does the scene have the "writes assets folder" permission?')
    return false
  }
  doc.name = name
  doc.saved = doc.rev
  commit()
  note(`Saved ${pathOf(name)}`)
  return true
}

const open = (path) => {
  const parsed = parseDrawing(readText(path))
  if (!parsed) {
    note(`${baseName(path)} is not a drawing this can open`)
    return
  }
  let strokes = parsed.strokes
  let cut = false
  while (pointCount(strokes) > MAX_POINTS) {
    strokes = strokes.slice(0, Math.floor(strokes.length * 0.9))
    cut = true
  }
  replaced({ name: stripExt(baseName(path)), w: parsed.w, h: parsed.h, bg: parsed.bg, strokes, rev: 0, saved: 0, gen: doc.gen })
  setUi({ panel: '', asking: '', note: cut ? 'Only the first strokes fit; the file is unchanged' : `Opened ${baseName(path)}` })
}

// "Drawing 3": the first name not taken in the folder.
const freshName = () => {
  const taken = listFiles(folder, ['.svg']).map((path) => stripExt(baseName(path)).toLowerCase())
  for (let n = 1; ; n++) if (!taken.includes(`drawing ${n}`)) return `Drawing ${n}`
}

// --------------------------------------------------------------- the rail

const Tool = ({ d, on, off, onClick, b, children }) => (
  <div className={`w-[${b}px] h-[${b}px] shrink-0 flex items-center justify-center rounded-xl ${on ? T.toolOn : off ? T.toolOff : T.tool}`}
    onClick={onClick}>
    {children || <Icon d={d} className={`w-[${Math.round(b * 0.5)}px] h-[${Math.round(b * 0.5)}px]`} />}
  </div>
)

// The tools, along the side (or the bottom of a tall screen). Not memo()'d
// itself, as a memo()'d component taken back whole would keep its tools from
// being drawn again alone: undo, redo and the menu read their own signals.
const UndoTool = memo(({ b, hcLook }) => <Tool b={b} d={ICONS.undo} off={!canUndo.value} onClick={tap(undo)} />)
const RedoTool = memo(({ b, hcLook }) => <Tool b={b} d={ICONS.redo} off={!canRedo.value} onClick={tap(redo)} />)
const MenuTool = memo(({ b, hcLook }) => (
  <Tool b={b} d={ICONS.menu} onClick={() => setUi({ panel: ui.panel === 'menu' ? '' : 'menu', asking: '' })}>
    <Icon d={ICONS.menu} className={`w-[${Math.round(b * 0.5)}px] h-[${Math.round(b * 0.5)}px]`} />
    {dirty.value ? <div className={`absolute top-[8px] right-[8px] w-[10px] h-[10px] rounded-full ${T.dot}`} /> : null}
  </Tool>
))
const Rail = ({ b, across, lefty, tool, pen, size, hcLook }) => {
  const color = pens()[pen] || pens()[0]
  const dot = Math.max(4, Math.round((SIZES[size] / 24) * b * 0.42))
  return (
    <div className={`flex ${across ? 'flex-row' : 'flex-col'} gap-[6px] p-[6px] ${T.rail}`} onPointerDown={() => {}}>
      <Tool b={b} d={across ? ICONS.down : lefty ? ICONS.right : ICONS.left} onClick={() => setUi({ collapsed: true, panel: '' })} />
      <Tool b={b} on={tool === 'pen'} onClick={() => setUi({ tool: 'pen', panel: ui.panel === 'pens' ? '' : 'pens' })}>
        <div className={`w-[${Math.round(b * 0.6)}px] h-[${Math.round(b * 0.6)}px] rounded-full flex items-center justify-center bg-[${inkOf(color)}] ${T.swatch}`}>
          <div className={`w-[${dot}px] h-[${dot}px] rounded-full ${color.toLowerCase() === '#ffffff' ? 'bg-black' : 'bg-white'}`} />
        </div>
      </Tool>
      <Tool b={b} d={ICONS.eraser} on={tool === 'eraser'} onClick={() => setUi({ tool: 'eraser', panel: ui.panel === 'pens' ? '' : ui.panel })} />
      <UndoTool b={b} hcLook={hcLook} />
      <RedoTool b={b} hcLook={hcLook} />
      <MenuTool b={b} hcLook={hcLook} />
    </div>
  )
}

// The page, drawn again in place when a finger, Undo or Redo drew into its
// canvas: what of the live stroke is not in it yet goes in first.
const Page = memo(({ W, H, src }) => {
  inked.value
  if (liveStroke()) {
    drawLive(false)
    keepLive()
  }
  return <img className={`w-[${W}px] h-[${H}px]`} src={src} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} />
})

// The page with no canvas: where nothing draws (keys and no touch screen),
// or where the frame had no room for one (frameos.canvas answered null, as a
// 13.3" colour e-paper does beside its panel's own). The drawing as a
// picture, drawn whole at every change, the stroke under the finger with it.
const PagePicture = memo(({ W, H, look, touch }) => {
  inked.value
  const bgRef = backgroundRef()
  const going = liveStroke()
  const picture = (
    <svg className={`w-[${W}px] h-[${H}px]`} viewBox={`0 0 ${CW} ${CH}`}>
      <rect x="0" y="0" width={CW} height={CH} fill={T.desk} />
      <rect x={px(0, ox)} y={px(0, oy)} width={doc.w * cs()} height={doc.h * cs()} fill={paperColor()} />
      {bgRef ? <PictureEl bgRef={bgRef} /> : null}
      {doc.strokes.map((stroke) => strokeEl(stroke, bgRef))}
      {going ? strokeEl(going, bgRef) : null}
    </svg>
  )
  if (!touch) return picture
  return (
    <div className={`w-[${W}px] h-[${H}px]`} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp}>{picture}</div>
  )
})

// Pens and brush sizes, next to the rail, `sw` a swatch.
const PensPanel = ({ sw, x, y }) => {
  const list = pens()
  const cols = hc ? 2 : 5
  return (
    <div className={`absolute left-[${x}px] ${y < 0 ? `bottom-[${-y}px]` : `top-[${y}px]`} flex flex-col gap-[${z(12)}px] p-[${z(12)}px] ${T.panel}`} onPointerDown={() => {}}>
      <div className={`grid grid-cols-${cols} gap-[${z(8)}px]`}>
        {list.map((color, i) => (
          <div className={`flex flex-col items-center ${hc ? 'gap-1' : ''}`} onClick={() => setUi({ pen: i, tool: 'pen', panel: '' })}>
            <div className={`w-[${sw}px] h-[${sw}px] rounded-full bg-[${color}] ${ui.pen === i && ui.tool === 'pen' ? T.swatchOn : T.swatch}`} />
            {hc ? <span className={`text-[${z(14)}px] font-semibold`}>{i === 0 ? 'Black' : 'White'}</span> : null}
          </div>
        ))}
      </div>
      <div className={`flex gap-[${z(8)}px]`}>
        {SIZES.map((size, i) => (
          <div className={`w-[${sw}px] h-[${sw}px] flex items-center justify-center rounded-xl ${ui.size === i ? T.sizeOn : T.size}`}
            onClick={() => setUi({ size: i, panel: '' })}>
            <div className={`w-[${Math.max(3, Math.round((size / 24) * sw * 0.7))}px] h-[${Math.max(3, Math.round((size / 24) * sw * 0.7))}px] rounded-full ${ui.size === i ? (hc ? 'bg-white' : 'bg-slate-900') : hc ? 'bg-black' : 'bg-white'}`} />
          </div>
        ))}
      </div>
      <span className={`text-[${z(14)}px]`}>{`${hc ? (ui.pen === 0 ? 'Black' : 'White') : PEN_NAMES[ui.pen] || ''} · ${SIZE_NAMES[ui.size]}`}</span>
    </div>
  )
}

// ---------------------------------------------------------------- sheets

const sheetSize = () => {
  if (roundGlass) {
    const side = Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)
    return [side, side]
  }
  // As wide as without corners, and short enough that its own clear them.
  return [Math.min(W - 24, z(560)), Math.min(H - 2 * Math.max(12, Math.ceil(corner * 0.6)), z(460))]
}

// The rail on a round panel: each tool on its own pad along the rim, on the
// left (the right for a left hand), spaced as they are on the straight rail.
const RoundRail = ({ b, lefty, tool, pen, size, hcLook }) => {
  const color = pens()[pen] || pens()[0]
  const dot = Math.max(4, Math.round((SIZES[size] / 24) * b * 0.42))
  const pad = b + 8
  const tools = [
    <Tool b={b} d={lefty ? ICONS.right : ICONS.left} onClick={() => setUi({ collapsed: true, panel: '' })} />,
    <Tool b={b} on={tool === 'pen'} onClick={() => setUi({ tool: 'pen', panel: ui.panel === 'pens' ? '' : 'pens' })}>
      <div className={`w-[${Math.round(b * 0.6)}px] h-[${Math.round(b * 0.6)}px] rounded-full flex items-center justify-center bg-[${inkOf(color)}] ${T.swatch}`}>
        <div className={`w-[${dot}px] h-[${dot}px] rounded-full ${color.toLowerCase() === '#ffffff' ? 'bg-black' : 'bg-white'}`} />
      </div>
    </Tool>,
    <Tool b={b} d={ICONS.eraser} on={tool === 'eraser'} onClick={() => setUi({ tool: 'eraser', panel: ui.panel === 'pens' ? '' : ui.panel })} />,
    <UndoTool b={b} hcLook={hcLook} />,
    <RedoTool b={b} hcLook={hcLook} />,
    <MenuTool b={b} hcLook={hcLook} />,
  ]
  return (
    <>
      {tools.map((t, i) => {
        const [x, y] = rimSpot(b, lefty, i, tools.length)
        return (
          <div className={`absolute left-[${x - pad / 2}px] top-[${y - pad / 2}px] p-[4px] rounded-full ${T.rail}`} onPointerDown={() => {}}>{t}</div>
        )
      })}
    </>
  )
}

// Where tool i of n stands on a round panel: centred on a circle a pad in from
// the rim, a pad and a little apart, the middle one level with the centre.
const rimSpot = (b, lefty, i, n) => {
  const r = Math.min(W, H) / 2 - 12 - (b + 8) / 2
  const step = (b + 10) / r
  const a = (i - (n - 1) / 2) * step
  const x = lefty ? W / 2 + r * Math.cos(a) : W / 2 - r * Math.cos(a)
  return [Math.round(x), Math.round(H / 2 + r * Math.sin(a))]
}

const MenuSheet = () => {
  const [w, h] = sheetSize()
  const close = () => setUi({ panel: '' })
  const dirty = doc.rev !== doc.saved && doc.strokes.length > 0
  const status = doc.name
    ? `${pathOf(doc.name)}${dirty ? ' · changes not saved' : ''}`
    : doc.strokes.length ? 'Not saved yet' : 'An empty page'
  if (ui.asking === 'new' || ui.asking === 'clear') {
    const isNew = ui.asking === 'new'
    return (
      <Sheet t={T} w={w} onClose={close}>
        <SheetBar t={T} title={isNew ? 'Start a new drawing?' : 'Clear the drawing?'} onClose={close} />
        <div className={`flex flex-col p-[${z(16)}px] gap-[${z(16)}px]`}>
          <span className={`text-[${z(18)}px]`}>{isNew
            ? (dirty ? 'The changes since it was last saved are lost.' : 'The page is put away; saved files stay.')
            : 'Every stroke goes. The picture under it stays.'}</span>
          <div className={`flex gap-[${z(12)}px]`}>
            <div className="flex-1"><Action t={T} label="Cancel" onClick={() => setUi({ asking: '' })} /></div>
            <div className="flex-1">
              <Action t={T} kind="danger" d={isNew ? ICONS.plus : ICONS.broom} label={isNew ? 'New drawing' : 'Clear'} onClick={() => {
                if (isNew) replaced(blank(W, H))
                else replaced(Object.assign({}, doc, { strokes: [], rev: (doc.rev || 0) + 1 }))
                setUi({ panel: '', asking: '', note: isNew ? 'A new page' : 'Cleared' })
              }} />
            </div>
          </div>
        </div>
      </Sheet>
    )
  }
  return (
    <Sheet t={T} w={w} onClose={close}>
      <SheetBar t={T} title={doc.name || 'Untitled drawing'} sub={status} onClose={close} />
      <div className={`grid grid-cols-2 gap-[${z(12)}px] p-[${z(16)}px]`}>
        <Action t={T} d={ICONS.save} kind="primary" label="Save" onClick={() => {
          if (doc.name) {
            if (save(doc.name)) setUi({ panel: '' })
          } else setUi({ panel: 'save', draft: freshName(), asking: '' })
        }} />
        <Action t={T} d={ICONS.file} label="Save as…" onClick={() => setUi({ panel: 'save', draft: doc.name || freshName(), asking: '' })} />
        <Action t={T} d={ICONS.folder} label="Open…" onClick={() => setUi({ panel: 'open', asking: '' })} />
        <Action t={T} d={ICONS.plus} label="New" onClick={() => {
          if (doc.strokes.length || doc.bg) setUi({ asking: 'new' })
          else setUi({ panel: '' })
        }} />
        <Action t={T} d={ICONS.image} label="Picture…" onClick={() => setUi({ panel: 'picture', asking: '' })} />
        <Action t={T} d={ICONS.broom} label="Clear…" onClick={() => setUi({ asking: doc.strokes.length ? 'clear' : '' })} />
      </div>
      {ui.note ? <div className={`mx-[${z(16)}px] mb-[${z(16)}px] px-[${z(16)}px] py-[${z(8)}px] rounded-[${z(12)}px] text-[${z(16)}px] ${T.button}`}>{ui.note}</div> : null}
    </Sheet>
  )
}

const OpenSheet = () => {
  const [w, h] = sheetSize()
  const files = listFiles(folder, ['.svg'])
  const close = () => setUi({ panel: '', asking: '' })
  return (
    <Sheet t={T} w={w} h={h} onClose={close}>
      <SheetBar t={T} title="Open a drawing" sub={`${folder}/ · ${files.length} ${files.length === 1 ? 'file' : 'files'}`}
        onBack={() => setUi({ panel: 'menu', asking: '' })} onClose={close} />
      <div className={`flex-1 overflow-y-auto p-[${z(12)}px]`}>
        <div className={`flex flex-col gap-[${z(8)}px]`}>
          {files.length === 0 ? <span className={`p-[${z(12)}px] text-[${z(18)}px] ${T.muted}`}>{`Nothing saved in ${folder} yet.`}</span> : null}
          {files.map((path) => {
            const name = stripExt(baseName(path))
            return (
              <FileRow t={T} d={ICONS.file} name={name} sub={name === doc.name ? 'Open now' : ''} asking={ui.asking === path}
                onOpen={() => open(path)}
                onAsk={() => setUi({ asking: path })}
                onCancel={() => setUi({ asking: '' })}
                onDelete={() => {
                  frameos.deleteAsset(path)
                  if (name === doc.name) {
                    doc.name = ''
                    commit()
                  }
                  setUi({ asking: '', note: `Deleted ${baseName(path)}` })
                }} />
            )
          })}
        </div>
      </div>
    </Sheet>
  )
}

const SaveSheet = () => {
  const [w, h] = sheetSize()
  const close = () => setUi({ panel: '', asking: '' })
  const name = safeName(ui.draft)
  const trySave = (replace) => {
    if (!name) {
      note('Give it a name first')
      return
    }
    if (!replace && name !== doc.name && frameos.assetExists(pathOf(name))) {
      setUi({ asking: 'replace' })
      return
    }
    if (save(name)) setUi({ panel: '', asking: '' })
  }
  return (
    <Sheet t={T} w={w} onClose={close}>
      <SheetBar t={T} title="Save the drawing" sub={`as an SVG file in ${folder}/`} onBack={() => setUi({ panel: 'menu', asking: '' })} onClose={close} />
      <div className={`flex flex-col gap-[${z(12)}px] p-[${z(16)}px]`}>
        {ui.asking === 'replace' ? (
          <div className={`flex flex-col gap-[${z(12)}px]`}>
            <span className={`text-[${z(18)}px]`}>{`"${name}" is there already. Replace it?`}</span>
            <div className={`flex gap-[${z(12)}px]`}>
              <div className="flex-1"><Action t={T} label="Cancel" onClick={() => setUi({ asking: '' })} /></div>
              <div className="flex-1"><Action t={T} kind="danger" label="Replace" onClick={() => trySave(true)} /></div>
            </div>
          </div>
        ) : (
          <NameForm t={T} value={ui.draft} placeholder="Name" label="Save"
            onChange={(v) => setUi({ draft: v, note: '' })} onSave={() => trySave(false)} />
        )}
        {ui.note ? <span className={`text-[${z(16)}px] ${T.muted}`}>{ui.note}</span> : null}
      </div>
    </Sheet>
  )
}

// A picture from the assets folder under the drawing, a folder at a time.
const PictureSheet = () => {
  const [w, h] = sheetSize()
  const close = () => setUi({ panel: '', asking: '' })
  const here = ui.browse || ''
  const { folders, files } = listFolder(here, IMAGES)
  const up = here.includes('/') ? here.slice(0, here.lastIndexOf('/')) : ''
  return (
    <Sheet t={T} w={w} h={h} onClose={close}>
      <SheetBar t={T} title="Draw over a picture" sub={here ? `${here}/` : 'The assets folder'}
        onBack={() => setUi({ panel: 'menu' })} onClose={close} />
      <div className={`flex-1 overflow-y-auto p-[${z(12)}px]`}>
        <div className={`flex flex-col gap-[${z(8)}px]`}>
          {doc.bg ? (
            <FileRow t={T} d={ICONS.close} name="No picture" sub={`Now: ${doc.bg}`} onOpen={() => {
              replaced(Object.assign({}, doc, { bg: '', rev: (doc.rev || 0) + 1 }))
              setUi({ panel: '' })
            }} />
          ) : null}
          {here ? <FileRow t={T} d={ICONS.up} name="Up" sub={up ? `${up}/` : 'The assets folder'} onOpen={() => setUi({ browse: up })} /> : null}
          {folders.slice(0, 200).map((path) => (
            <FileRow t={T} d={ICONS.folder} name={baseName(path)} onOpen={() => setUi({ browse: path.replace(/\/$/, '') })} />
          ))}
          {files.slice(0, 200).map((path) => (
            <FileRow t={T} d={ICONS.image} name={baseName(path)} sub={path === doc.bg ? 'Under the drawing now' : ''} onOpen={() => {
              replaced(Object.assign({}, doc, { bg: path, rev: (doc.rev || 0) + 1 }))
              setUi({ panel: '', note: `Drawing over ${baseName(path)}` })
            }} />
          ))}
          {!folders.length && !files.length ? <span className={`p-[${z(12)}px] text-[${z(18)}px] ${T.muted}`}>No pictures here (PNG or JPEG).</span> : null}
        </div>
      </div>
    </Sheet>
  )
}

// ------------------------------------------------------------------- get

export function get(app, context) {
  W = Math.round(context.imageWidth ?? app.frame.width)
  H = Math.round(context.imageHeight ?? app.frame.height)
  roundGlass = context.round === true
  corner = roundGlass ? 0 : context.cornerRadius || 0
  k = Math.max(1, Math.min(4, app.frame.scale || 1))
  if (W * k * H * k > 4096 * 4096) k = 1
  CW = Math.round(W * k)
  CH = Math.round(H * k)
  hc = highContrast(app)
  const inks = !hc && app.frame.paper === true && app.frame.color !== false
  T = hc ? THEMES.high : inks ? THEMES.ink : THEMES.color
  // Before 2026.11.10 the runtime said a slow panel as `paper`.
  fast = app.frame.fast ?? !app.frame.paper
  // Sized for a finger at 480 px of the shorter side: on a bigger screen the
  // frame's render scale makes it larger (automatic: 2 on a 10" e-paper), so
  // the scene grows no larger by itself. A screen under 320 px (or a round
  // one's square inside the circle) gets the sheets and panels a little
  // smaller, so they fit.
  // A panel twice that or more at render scale 1 (a 13.3" colour e-paper,
  // 1200x1600) is drawn twice as large here, or its tools are a strip.
  const inner = roundGlass ? Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2) : Math.min(W, H)
  big = inner >= 960 ? 2 : 1
  setZoom(big > 1 ? big : Math.max(0.7, Math.min(1, inner / 320)))
  // The default cream paper is white on colour e-paper; a colour picked stays.
  const asked = hexColor(app.state.paper)
  paper = inks && (!asked || asked.toLowerCase() === '#fbf8f1') ? '#ffffff' : asked || '#fbf8f1'
  folder = safeFolder(app.state.folder, 'Drawings')
  doc = loadDoc(app, W, H)
  ui = loadUi()
  if (ui.size < 0 || ui.size >= SIZES.length) ui.size = Math.max(0, Math.min(3, (parseInt(app.state.brush) || 2) - 1))
  if (ui.pen >= pens().length) ui.pen = 0
  live = live || frameos.recall('live') || null
  fitView()

  keysOnly = noGlass(app)
  const look = [hc, paper, doc.bg, CW, CH, doc.w, doc.h, doc.gen].join('|')
  canvas = keysOnly && !live ? null : frameos.canvas('sketch', CW, CH, T.desk)
  // Drawn again when the canvas is new or anything it was drawn from changed.
  if (canvas && (canvas.fresh || frameos.recall('look') !== look)) {
    paintAll()
    frameos.remember('look', look)
    liveDrawn = 0 // a stroke going on goes in again whole
  }

  const lefty = app.state.hand === 'left'
  // The rail's buttons as on a 480 px screen at most: a bigger one is made
  // larger by the frame's render scale. Along the bottom of a tall screen and
  // the side of a wide one; along the longer side where the shorter is too
  // short for it (a 2.8" or 4.2" panel), with smaller buttons where neither
  // is long enough (a watch).
  let across = H > W
  let b = Math.max(44, Math.min(56 * big, Math.round(Math.min(W, H) * 0.115)))
  // Clear of the glass's corners: the rail between them, in from both edges.
  const inset = Math.ceil(corner * 0.35)
  const fits = (long, size) => 6 * size + 5 * 6 + 12 <= long - 2 * Math.max(Math.round(size * 0.15), inset)
  if (!roundGlass && !fits(across ? W : H, b)) {
    if (fits(across ? H : W, b)) across = !across
    else {
      across = W > H
      while (b > 32 && !fits(across ? W : H, b)) b--
    }
  }
  const railLong = 6 * b + 5 * 6 + 12
  const margin = Math.max(Math.round(b * 0.15), inset)
  const railX = across ? Math.round((W - railLong) / 2) : lefty ? W - margin - (b + 12) : margin
  const railY = across ? H - margin - (b + 12) : Math.round((H - railLong) / 2)
  show()
  // The pens panel, beside the rail (above it on a tall screen: a negative
  // y is a distance from the bottom).
  // Its swatches as the rail's buttons, smaller where the room above the
  // rail or across the screen is short.
  const swatchRows = hc ? 1 : 2
  const fixedH = (swatchRows - 1) * z(8) + (hc ? z(24) : 0) + z(20) + 2 * z(12) + 2 * z(12)
  const edge = Math.max(8, inset)
  const roomH = across ? railY - 2 * edge : H - 2 * edge
  const sw = Math.max(24, Math.min(Math.round(b * 0.82), Math.floor((roomH - fixedH) / (swatchRows + 1)),
    Math.floor((W - 2 * edge - 2 * z(12) - 4 * z(8)) / 5)))
  const panelW = Math.max((hc ? 2 : 5) * sw + (hc ? 1 : 4) * z(8), 4 * sw + 3 * z(8)) + 2 * z(12)
  const panelH = sw * (swatchRows + 1) + fixedH
  const panelX = across ? Math.max(edge, Math.min(W - panelW - edge, railX + b + 12))
    : lefty ? Math.max(edge, railX - panelW - 8) : Math.max(edge, Math.min(W - panelW - edge, railX + b + 12 + 8))
  const panelY = across ? -(H - railY + 8) : Math.max(edge, Math.min(H - panelH - edge, railY + b))

  return (
    <div className={`w-[${W}px] h-[${H}px] bg-[${T.desk}]`}>
      {canvas ? <Page W={W} H={H} src={canvas} />
        : <PagePicture W={W} H={H} look={`${look}|${doc.rev}|${doc.strokes.length}`} touch={!keysOnly} />}
      {!doc.strokes.length && !doc.bg && !live && !ui.panel ? (
        // Beside the rail, in type that fits there.
        (() => {
          const words = keysOnly ? 'No touch screen here: the menu opens a drawing' : 'Draw with a finger'
          const wide = (n) => Math.min(words.length, 24) * 0.52 * n // the longest line at n px, about
          // In the middle, or beside a rail it would run into.
          const rail = margin + b + 12 + 8
          const off = roundGlass || across || (W - wide(z(24))) / 2 - 12 >= rail ? 0 : rail
          const box = roundGlass ? (lefty ? `left-0 right-[${b}px] top-0 bottom-0` : `left-[${b}px] right-0 top-0 bottom-0`)
            : across ? `left-0 right-0 top-0 bottom-[${rail}px]`
            : lefty ? `left-0 right-[${off}px] top-0 bottom-0` : `left-[${off}px] right-0 top-0 bottom-0`
          const room = W - (roundGlass ? 2 * b : off) - 24
          const size = Math.max(12, Math.min(z(24), Math.floor(room / wide(1))))
          return (
            <div className={`absolute ${box} flex items-center justify-center`}>
              <div className={`max-w-[${room}px] text-center text-[${size}px] ${app.frame.paper && !hc && !inks ? 'text-slate-600' : T.hint}`}>{words}</div>
            </div>
          )
        })()
      ) : null}
      {roundGlass ? (
        ui.collapsed ? (
          (() => {
            const [x, y] = rimSpot(b, lefty, 2.5, 6)
            return (
              <div className={`absolute left-[${x - (b + 12) / 2}px] top-[${y - (b + 12) / 2}px] p-[6px] rounded-full ${T.rail}`} onPointerDown={() => {}}>
                <Tool b={b} d={ICONS.brush} onClick={() => setUi({ collapsed: false })} />
              </div>
            )
          })()
        ) : (
          <RoundRail b={b} lefty={lefty} tool={ui.tool} pen={ui.pen} size={ui.size} hcLook={hc} />
        )
      ) : ui.collapsed ? (
        <div className={`absolute ${lefty ? `right-[${margin}px]` : `left-[${margin}px]`} ${across ? `bottom-[${margin}px]` : `top-[${margin}px]`} p-[6px] ${T.rail}`}
          onPointerDown={() => {}}>
          <Tool b={b} d={ICONS.brush} onClick={() => setUi({ collapsed: false })} />
        </div>
      ) : (
        <div className={`absolute left-[${railX}px] top-[${railY}px]`}>
          <Rail b={b} across={across} lefty={lefty} tool={ui.tool} pen={ui.pen} size={ui.size} hcLook={hc} />
        </div>
      )}
      {ui.panel === 'pens' && !ui.collapsed ? (
        roundGlass ? <PensPanel sw={sw} x={Math.round((W - panelW) / 2 + (lefty ? -0.55 : 0.55) * b)} y={Math.round((H - panelH) / 2)} /> : <PensPanel sw={sw} x={panelX} y={panelY} />
      ) : null}
      {ui.note && !ui.panel ? (
        <div className={roundGlass ? `absolute top-[${Math.round(H * 0.16)}px] left-0 right-0 flex justify-center` : "absolute top-[12px] left-0 right-0 flex justify-center"}>
          <div className={`px-[${z(16)}px] py-[${z(8)}px] rounded-[${z(12)}px] text-[${z(16)}px] max-w-[${Math.round(W * 0.7)}px] ${T.note}`} onPointerDown={() => {}}
            onClick={() => setUi({ note: '' })}>{ui.note}</div>
        </div>
      ) : null}
      {ui.panel === 'menu' ? <MenuSheet /> : null}
      {ui.panel === 'open' ? <OpenSheet /> : null}
      {ui.panel === 'save' ? <SaveSheet /> : null}
      {ui.panel === 'picture' ? <PictureSheet /> : null}
    </div>
  )
}

// The frame's Back leaves what is open first, as its own buttons do: a
// question is not asked, a sheet the menu opened goes back to the menu, the
// menu or the pens close, a rail put away comes back. With nothing open it is
// the frame's: never an undo, which a swipe in from the screen's edge (a touch
// frame's Back and Forward) would make by accident. The rail's Undo and Redo
// do that, and Ctrl+Z / Ctrl+Y on a keyboard.
export function onEvent(app, context) {
  if (!doc) doc = loadDoc(app, W, H)
  if (!ui) ui = loadUi()
  const key = context.payload?.key || ''
  if (context.event === 'back') {
    if (ui.asking) {
      setUi({ asking: '' })
      return true
    }
    if (ui.panel === 'open' || ui.panel === 'save' || ui.panel === 'picture') {
      setUi({ panel: 'menu' })
      return true
    }
    if (ui.panel) {
      setUi({ panel: '' })
      return true
    }
    if (ui.collapsed) {
      setUi({ collapsed: false })
      return true
    }
  }
  if (context.event === 'keyDown' && context.payload?.ctrl && key.toLowerCase() === 'z') {
    if (doc.strokes.length) undo()
    return true
  }
  if (context.event === 'keyDown' && context.payload?.ctrl && key.toLowerCase() === 'y') {
    if (redoStack().length) redo()
    return true
  }
  return false
}
