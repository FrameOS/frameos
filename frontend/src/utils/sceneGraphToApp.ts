// A scene's node graph written as a scene that is one app
// (docs/graph-to-app.md; docs/greenfield.md steps 1.6 and 1.7 call it "the
// lowering"). The other direction, a one-app scene as the three nodes an older
// runtime reads, is utils/sceneApp.ts.
//
// `graphToApp(scene)` answers `{ scene, problems, notes }`: the same scene with
// no nodes, `"app"` naming an app made here, or `scene: null` and why
// (`problems`, one per node that has no way to be written yet). What it makes
// calls the public `frameos` API alone, as an app anyone wrote does: each JS
// app of the graph is a module under `apps/`, as it was, and `app.ts` (or
// `app.tsx`) is what the nodes and edges said.
//
// This file imports nothing and is written so that the frame's own QuickJS
// runs it as it is (test_graph_to_app.nim does): no enums, no namespaces, no
// decorators. frameos/src/frameos/scene_compiler.nim is the compiler it stands
// beside: what an edge is, the order inputs are set in and what each built-in
// node does are that file's, and the two are held together by rendering every
// graph both ways.

export const GRAPH_TO_APP_FIRST_RUNTIME = '2026.12.3'

/** The key of the app a graph becomes, in the scene's `apps`. */
export const GRAPH_APP_KEY = 'scene'

export interface GraphToAppProblem {
  /** The node's id in the scene, '' for the scene itself. */
  node: string
  /** What the node is: an app's keyword (`render/text`), any other node's type (`scene`, `code`), `graph` for the scene. */
  kind: string
  message: string
}

export interface GraphToAppResult {
  scene: any | null
  problems: GraphToAppProblem[]
  notes: string[]
}

const MAIN_FILES = ['app.ts', 'app.js', 'app.tsx', 'app.jsx']
const CODE_FILE = /\.(ts|tsx|js|jsx)$/
// The apps the program runs as JavaScript (scene_compiler.nim `ProgramApps`).
const LOGIC_APPS = ['logic/ifElse', 'logic/setAsState', 'logic/nextSleepDuration', 'logic/breakIfRendering']
const DATA_APPS = ['data/log', 'data/parseJson', 'data/prettyJson']
// The types `typed` in the helpers converts; any other value goes as it is.
const TYPED = ['integer', 'float', 'boolean', 'string', 'text', 'select', 'json', 'color']
// The placements of Render Image an app can say for a picture (`fit`).
const FITS = ['cover', 'contain', 'stretch', 'center']
// The built-in apps that draw from a flow, each into the room it is in (a scene node does too).
const DRAWING = ['render/image', 'render/split', 'render/text', 'render/color', 'render/gradient', 'render/svg']
const CELL = /^render_functions\[(\d+)\]\[(\d+)\]$/

// ---------------------------------------------------------------- helpers
//
// graph.ts in the app made: what the graph needed around its nodes. Each
// piece is text here and goes in only when the scene uses it (a device parses
// the file at every scene start). Plain JavaScript, so it reads the same in
// an app.ts and an app.tsx.

interface Helper {
  needs: string[]
  code: string
}

const HELPERS: Record<string, Helper> = {
  base: {
    needs: [],
    code: `const api = frameos
export let app = null
export let context = null
let rendering = 0
let picture = null
let failed = null
let fitNow = ''
export const enter = (a, c) => {
  app = a
  context = c
}
const said = (e) => (e && e.message) || String(e)
`,
  },
  typed: {
    needs: ['base'],
    code: `// A value as a field of this type holds it (values.nim valueFromJsonByType).
export const typed = (type, v) => {
  switch (type) {
    case '':
      return v
    case 'integer':
      return typeof v == 'number' ? Math.trunc(v) : typeof v == 'string' && /^[+-]?\\d+$/.test(v) ? parseInt(v, 10) : 0
    case 'float':
      return typeof v == 'number' ? v : typeof v == 'string' && v !== '' && v.trim() === v && !isNaN(+v) ? +v : 0
    case 'boolean':
      return typeof v == 'boolean' ? v : typeof v == 'string' && /^(true|1|yes|y)$/i.test(v)
    case 'json':
      return v === undefined ? null : v
    case 'color':
      return typeof v == 'string' ? v : '#000000'
  }
  return typeof v == 'string' ? v : v === undefined ? '' : JSON.stringify(v)
}
const zero = (type) =>
  ({ integer: 0, float: 0, boolean: false, string: '', text: '', select: '', color: '#000000' })[type] ?? null
`,
  },
  config: {
    needs: ['typed'],
    code: `// A node's config: its app's defaults under what the node set, each in its field's type.
export const config = (values, types) => {
  for (const k in types) values[k] = typed(types[k], values[k])
  return values
}
`,
  },
  node: {
    needs: ['base'],
    code: `// The app object a module of the graph is called with: its node's.
const nodes = {}
export const node = (id, name, category, config) =>
  (nodes[id] = { nodeId: id, nodeName: name, category, config, state: app.state, frame: app.frame, log: app.log, logError: app.logError })
export const sameNode = (id, name, category, config) => nodes[id] || node(id, name, category, config)
// One of its functions, when it has it. \`fit\` is how the image node it feeds
// places its picture: what a fetch in it that says no fit gets (frameosFor).
export const call = (module, name, a, fit, c) => {
  const m = (module && module.default) || module
  if (typeof m[name] != 'function') return undefined
  const was = fitNow
  fitNow = fit || ''
  const cx = c || context
  try {
    // The placement is what the image node offered with its canvas (context.targetFit).
    return m[name](a, fit ? { __proto__: cx, targetFit: fit } : cx)
  } finally {
    fitNow = was
  }
}
`,
  },
  panel: {
    needs: ['base'],
    code: `// The context of a .ts or .js app beside a .tsx one: the canvas in the panel's pixels.
export const panel = () => {
  const s = app.frame.scale || 1
  return s == 1
    ? context
    : { __proto__: context, imageWidth: Math.round(context.imageWidth * s), imageHeight: Math.round(context.imageHeight * s) }
}
`,
  },
  panelP: {
    needs: ['paint'],
    code: `// The context of a .ts or .js app beside a .tsx one: its room in the panel's pixels.
export const panel = () => {
  const s = app.frame.scale || 1
  if (s == 1) return context
  const w = room ? room[2] : Math.round(context.imageWidth * s)
  const h = room ? room[3] : Math.round(context.imageHeight * s)
  return { __proto__: context, imageWidth: w, imageHeight: h, targetWidth: w, targetHeight: h }
}
`,
  },
  init: {
    needs: ['node'],
    code: `// A module's init(), as the runtime calls an app's: an async one goes on between renders.
export const init = (module, a) => {
  const r = call(module, 'init', a)
  if (r && typeof r.then == 'function') r.then(undefined, (e) => api.error('init() failed: ' + said(e)))
}
`,
  },
  frameosFor: {
    needs: ['base'],
    code: `// \`frameos\` as one module of the graph sees it. A picture it fetches without
// a fit is placed as the image node it feeds says (in the graph the node
// offered its canvas and placement to the app), and what it remembers is its
// own: every app of the graph kept its values apart. Stretch is not said: it
// is what the render of a scene that is one app offers a fetch already, and
// said, a host would hand the module the picture stretched where the graph
// handed it the picture as it came (one it draws inside a UI of its own).
const withFit = (o) =>
  !fitNow || fitNow == 'stretch' || (o && (o.fit || o.keep)) ? o : { ...o, fit: fitNow }
export const frameosFor = (id) => ({
  __proto__: api,
  fetchImage: (url, o) => api.fetchImage(url, withFit(o)),
  loadAssetImage: (path, o) => api.loadAssetImage(path, withFit(o)),
  remember: (key, value) => api.remember(id + ':' + key, value),
  recall: (key) => api.recall(id + ':' + key),
})
`,
  },
  frameosForP: {
    needs: ['paint'],
    code: `// \`frameos\` as one module of the graph sees it. A picture it fetches without
// a fit is placed as the image node it feeds says (in the graph the node
// offered its canvas and placement to the app), and what it remembers is its
// own: every app of the graph kept its values apart. Alone in a render,
// stretch is not said: it is what the render of a scene that is one app
// offers a fetch already, and said, a host would hand the module the picture
// stretched where the graph handed it the picture as it came (one it draws
// inside a UI of its own). Beside other pictures the photo goes in the box
// of the canvas that is its node's room, and a box the module says is in it.
const fetching = (call, what, o) => {
  if (!fitNow || (o && o.keep)) return call(what, o)
  if (lone) return call(what, fitNow == 'stretch' || (o && o.fit) ? o : { ...o, fit: fitNow })
  const [x, y, w, h] = own(here())
  const b = o && o.box
  const r = call(what, { ...o, fit: (o && o.fit) || fitNow, box: b ? [x + b[0], y + b[1], b[2], b[3]] : [x, y, w, h] })
  if (r && r.image) placed = r.image.id
  return r
}
export const frameosFor = (id) => ({
  __proto__: api,
  fetchImage: (url, o) => fetching(api.fetchImage, url, o),
  loadAssetImage: (path, o) => fetching(api.loadAssetImage, path, o),
  remember: (key, value) => api.remember(id + ':' + key, value),
  recall: (key) => api.recall(id + ':' + key),
})
`,
  },
  inline: {
    needs: ['base'],
    code: `// A snippet written on an edge: its value, or nothing when it throws.
export const inline = (f) => {
  try {
    return f(app.state, {}, context)
  } catch (e) {
    api.error(said(e))
    return null
  }
}
`,
  },
  code: {
    needs: ['typed'],
    code: `// A code node: its value in its output's type, the type's zero when it throws.
// What its code leaves undefined is null there: the text "null" as text.
export const code = (type, f, args) => {
  try {
    const v = f(app.state, args, context)
    return typed(type, v === undefined ? null : v)
  } catch (e) {
    api.error(said(e))
    return zero(type)
  }
}
`,
  },
  read: {
    needs: [],
    code: `// A field of a built-in logic or data app, in its kind (s string, b boolean,
// j JSON, f a number, i an integer), its default when nothing is set.
export const read = (x, t, d) => {
  if (x == null) return d
  if (t == 's') return String(x)
  if (t == 'b') return typeof x == 'string' ? /^(true|1|yes|y)$/i.test(x) : !!x
  if (t == 'j') return x
  const n = +x
  return x === '' || n != n ? d : t == 'f' ? n : Math.trunc(n)
}
`,
  },
  setAsState: {
    needs: ['base', 'read'],
    code: `// Set as state: a text or a JSON value under a key of the scene's state.
export const setAsState = (c) => {
  const text = read(c.valueString, 's', '')
  const json = read(c.valueJson, 'j', null)
  const key = read(c.stateKey, 's', '')
  if (text && json != null) return api.error('Both valueString and valueJson are set. Only one can be set.')
  if (json != null) api.setState(key, json)
  else if (text) api.setState(key, text)
  if (read(c.debugLog, 'b', false)) api.log({ key, value: app.state[key] ?? null })
}
`,
  },
  nextSleep: {
    needs: ['base', 'read'],
    code: `// Next sleep duration: how long the frame sleeps after this render.
export const nextSleep = (c) => {
  const seconds = read(c.duration, 'f', 0)
  api.setNextSleep(seconds)
  api.log('Set sleep duration between renders to ' + seconds + ' seconds')
}
`,
  },
  paint: {
    needs: ['base'],
    code: `// What a render draws, in the order it is drawn. \`room\` is where the node
// now running draws: [x, y, width, height] in the panel's pixels, null for
// the whole canvas; a split's cell is a room. Until a photo is in the canvas
// what was drawn waits in \`drawn\`, a [room, picture] each, and is one
// picture at the end. Once one is (\`canvas\`: what a fetch with a box, or
// frameos.placeImage, answers), each picture is drawn over it as it comes.
// A picture is a UI or an <svg> an app returned as JSX, a <Scene>, SVG
// markup ({ svg }) or a fill ({ fill }). \`lone\` is a render's one image
// node making its picture, \`placed\` the photo a fetch put in its room, and
// \`top\` the render's own context.
let room = null
let top = null
let lone = true
let placed = 0
let drawn = []
let canvas = null
let ids = 0
const isRef = (v) => v != null && v.__frameosType == 'imageRef'
const isMarkup = (v) => v.fill != null || typeof v.svg == 'string'
const scale = () => (SCALED ? app.frame.scale || 1 : 1)
const whole = () => [0, 0, Math.round(top.imageWidth * scale()), Math.round(top.imageHeight * scale())]
const here = () => room || whole()
const isWhole = (r) => r[0] == 0 && r[1] == 0 && r[2] == whole()[2] && r[3] == whole()[3]
// A room in the app's pixels: what a box, a class and an <svg> are given in.
const own = (r) => r.map((n) => +(n / scale()).toFixed(3))
const el = (className, children) => ({ type: 'div', props: { className, children } })
const at = (name, n) => (n < 0 ? '-' : '') + name + '-[' + Math.abs(n) + 'px]'
const css = (r) => {
  const [x, y, w, h] = own(r)
  return 'absolute ' + at('left', x) + ' ' + at('top', y) + ' w-[' + w + 'px] h-[' + h + 'px]'
}
// The parts of the room a outside the room b.
const around = (a, b) => {
  const x0 = Math.max(a[0], b[0])
  const y0 = Math.max(a[1], b[1])
  const x1 = Math.min(a[0] + a[2], b[0] + b[2])
  const y1 = Math.min(a[1] + a[3], b[1] + b[3])
  if (x1 <= x0 || y1 <= y0) return [a]
  const out = []
  if (y0 > a[1]) out.push([a[0], a[1], a[2], y0 - a[1]])
  if (y1 < a[1] + a[3]) out.push([a[0], y1, a[2], a[1] + a[3] - y1])
  if (x0 > a[0]) out.push([a[0], y0, x0 - a[0], y1 - y0])
  if (x1 < a[0] + a[2]) out.push([x1, y0, a[0] + a[2] - x1, y1 - y0])
  return out
}
// SVG markup with names of its own: an id is the whole document's, and two
// cells may hold the same app's.
const named = (svg) => {
  const p = 'g' + ++ids + '-'
  return svg
    .replace(/\\bid="/g, 'id="' + p)
    .replace(/url\\(#/g, 'url(#' + p)
    .replace(/href="#/g, 'href="#' + p)
}
// A picture of the room r as SVG markup, the part of it the window w shows:
// a nested <svg> is a viewport that clips.
const markup = (w, r, v) => {
  const [x, y, ww, wh] = own(w)
  const [rx, ry, rw, rh] = own(r)
  if (v.fill != null) return '<rect x="' + x + '" y="' + y + '" width="' + ww + '" height="' + wh + '" fill="' + v.fill + '"/>'
  const inner = named(v.svg).replace(/<svg\\b([^>]*)>/, (m, a) => {
    const read = (n) => (a.match(new RegExp('\\\\s' + n + '="([^"]*)"')) || [])[1]
    const box = read('viewBox') || '0 0 ' + (parseFloat(read('width')) || rw) + ' ' + (parseFloat(read('height')) || rh)
    const rest = a.replace(/\\s(x|y|width|height|viewBox)="[^"]*"/g, '')
    return '<svg' + rest + ' x="' + (rx - x) + '" y="' + (ry - y) + '" width="' + rw + '" height="' + rh + '" viewBox="' + box + '">'
  })
  return '<svg x="' + x + '" y="' + y + '" width="' + ww + '" height="' + wh + '" viewBox="0 0 ' + ww + ' ' + wh + '">' + inner + '</svg>'
}
const document = (body) => {
  const [, , w, h] = own(whole())
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">' + body + '</svg>'
}
// A picture as an element of a UI: one an app returned fills its room unless
// its own classes size it, as it filled the canvas.
const element = (v) => {
  if (v.fill != null) return el('w-full h-full bg-[' + v.fill + ']')
  if (typeof v.svg == 'string') {
    if (typeof xml != 'function')
      throw new Error('SVG an app answered as text beside a UI in one picture: not written as an app yet (docs/graph-to-app.md)')
    // Stretched over its room, as an SVG drawn at a size is (its width and height its viewBox, where it has none).
    v = xml(named(v.svg))
    const p = v.props
    const w = parseFloat(p.width)
    const h = parseFloat(p.height)
    v = { ...v, props: { ...p, preserveAspectRatio: 'none', ...(!p.viewBox && w > 0 && h > 0 ? { viewBox: '0 0 ' + w + ' ' + h } : {}) } }
  }
  return v.type == 'Scene' ? v : { ...v, props: { ...v.props, className: 'w-full h-full ' + (v.props.className || '') } }
}
const windowed = (w, r, v) =>
  el(css(w) + ' overflow-hidden flex', w == r ? element(v) : el(css([r[0] - w[0], r[1] - w[1], r[2], r[3]]) + ' flex', element(v)))
// Over the canvas: the part of a picture of the room r that the window w shows.
const over = (w, r, v) => {
  if (v.type == 'Scene')
    throw new Error('A scene beside a photo in one picture: not written as an app yet (docs/graph-to-app.md)')
  if (isMarkup(v)) api.draw(canvas, document(markup(w, r, v)))
  else api.draw(canvas, w == r && isWhole(r) ? v : el('relative w-full h-full', windowed(w, r, v)))
}
export const put = (v) => {
  const r = here()
  if (canvas) over(r, r, v)
  else drawn.push([r, v])
}
// A photo is in the canvas, in this room: what was drawn before it shows around it.
const photo = (v) => {
  if (canvas) return
  canvas = v
  const r = here()
  const before = drawn
  drawn = []
  for (const [ir, iv] of before) for (const w of around(ir, r)) over(w, ir, iv)
}
// An error as the picture a built-in app answered with (utils/image.nim
// writeError): its words in the middle of a white room, sized by the room.
export const errorPicture = (message) => {
  const [, , W, H] = own(here())
  const s = scale()
  const m = Math.min(W, H) * s
  return el(
    'w-full h-full bg-white text-black text-center flex flex-col justify-center leading-[1.149] p-[' +
      +(Math.max(16, m / 20) / s).toFixed(2) + 'px] text-[' + +(Math.max(16, Math.min(44, m / 24)) / s).toFixed(2) + 'px]',
    message.split('\\n').map((line) => el('', line))
  )
}
// A room of the one the node is in, for a flow that draws there: a split's cell.
export const inside = (r, index, flow) => {
  const was = [room, context]
  room = r
  const w = Math.max(1, Math.round(r[2] / scale()))
  const h = Math.max(1, Math.round(r[3] / scale()))
  context = {
    __proto__: context,
    imageWidth: w,
    imageHeight: h,
    targetWidth: w,
    targetHeight: h,
    round: false,
    loopIndex: index,
    loopKey: (context.loopKey || '.') + '/' + index,
  }
  try {
    flow()
  } finally {
    room = was[0]
    context = was[1]
  }
}
`,
  },
  render: {
    needs: ['base'],
    code: `// A render: the flows of the scene's render events, and the picture they made.
// A render that draws nothing leaves the scene's background. A picture that
// could not be made is the scene's error when nothing else was drawn, and a
// log line under what was.
export const render = (a, c, flows) => {
  enter(a, c)
  picture = null
  failed = null
  rendering++
  try {
    flows()
  } finally {
    rendering--
  }
  if (failed && picture == null) throw failed
  if (failed) api.error(said(failed))
  return picture ?? api.svg('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')
}
`,
  },
  renderP: {
    needs: ['paint'],
    code: `// A render: the flows of the scene's render events, and the picture they made.
// A render that draws nothing leaves the scene's background. A picture that
// could not be made is the scene's error when nothing else was drawn, and a
// log line under what was.
export const render = (a, c, flows) => {
  enter(a, c)
  top = c
  room = null
  drawn = []
  canvas = null
  failed = null
  ids = 0
  rendering++
  try {
    flows()
  } finally {
    rendering--
  }
  if (failed && !canvas && !drawn.length) throw failed
  if (failed) api.error(said(failed))
  if (canvas) return canvas
  const all = drawn
  drawn = []
  if (!all.length) return api.svg('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')
  // One picture over the whole canvas is the scene's as it is: a UI keeps its handlers.
  if (all.length == 1 && isWhole(all[0][0]) && all[0][1].fill == null) return all[0][1]
  if (all.every((d) => isMarkup(d[1]))) return api.svg(document(all.map((d) => markup(d[0], d[0], d[1])).join('')))
  return el(
    'relative w-full h-full',
    all.map((d) => windowed(d[0], d[0], d[1]))
  )
}
`,
  },
  breakIfRendering: {
    needs: ['base'],
    code: `export const breakIfRendering = () => {
  if (rendering) throw new Error('Abording run because scene is rendering')
}
`,
  },
  image: {
    needs: ['base'],
    code: `// Render Image: its picture, placed. The first of a render is the scene's
// picture; a photo already there takes a UI or an SVG drawn over it, and a UI
// takes a UI as a layer above it.
const FITS = ['cover', 'contain', 'stretch', 'center']
const isRef = (v) => v != null && v.__frameosType == 'imageRef'
// A UI an app returned as JSX (not an <svg>, which is drawn as it is), and one as a layer of the canvas's size.
const isUi = (v) => v != null && typeof v.type == 'string' && v.type != 'svg' && v.props != null
const layer = (v) => ({ type: 'div', props: { className: 'absolute inset-0', children: v } })
const place = (v, fit) => {
  const s = SCALED ? app.frame.scale || 1 : 1
  const W = context.imageWidth
  const H = context.imageHeight
  const w = v.width / s
  const h = v.height / s
  // Stretched is what the scene does with its app's picture; one of the
  // canvas's size was fitted where it was made.
  if (fit == 'stretch' || !W || !H || (w == W && h == H)) return null
  let part = [0, 0, v.width, v.height]
  let box = [0, 0, W, H]
  if (fit == 'cover') {
    const k = Math.max(W / w, H / h)
    part = [(v.width - (W / k) * s) / 2, (v.height - (H / k) * s) / 2, (W / k) * s, (H / k) * s]
  } else if (fit == 'contain') {
    const k = Math.min(W / w, H / h)
    box = [(W - w * k) / 2, (H - h * k) / 2, w * k, h * k]
  } else {
    const bw = Math.min(w, W)
    const bh = Math.min(h, H)
    part = [(v.width - bw * s) / 2, (v.height - bh * s) / 2, bw * s, bh * s]
    box = [(W - bw) / 2, (H - bh) / 2, bw, bh]
  }
  return api.placeImage(v, { part, box })
}
export const image = (fit, make) => {
  if (!FITS.includes(fit))
    throw new Error('Render Image: the placement "' + fit + '" is not written as an app yet (docs/graph-to-app.md)')
  let v
  try {
    v = make(fit)
  } catch (e) {
    // What made the picture failed: the flow goes on without it (render).
    failed = failed || e
    return
  }
  if (v == null) throw new Error('No image provided.')
  if (isRef(v)) v = place(v, fit) || v
  if (picture == null) picture = v
  else if (isRef(picture) && !isRef(v) && api.draw(picture, typeof v.svg == 'string' ? v.svg : v)) return
  else if (isUi(picture) && isUi(v)) picture = { type: 'div', props: { className: 'relative w-full h-full', children: [layer(picture), layer(v)] } }
  else
    throw new Error(
      'Two pictures in one render that are not a photo or a UI and a UI drawn over it: not written as an app yet (docs/graph-to-app.md)'
    )
}
`,
  },
  imageP: {
    needs: ['paint'],
    code: `// Render Image: its picture, placed in the room the node is in. Alone in a
// render (\`sole\`) it is the scene's picture as it comes; beside others a
// photo goes into its box of the canvas and the rest is drawn over that.
const FITS = ['cover', 'contain', 'stretch', 'center']
// A picture the app holds, placed in the room r under a fit (frameos.placeImage).
const place = (v, fit, r) => {
  const s = scale()
  const [X, Y, W, H] = own(r)
  const w = v.width / s
  const h = v.height / s
  let part = [0, 0, v.width, v.height]
  let box = [X, Y, W, H]
  if (fit == 'cover') {
    const k = Math.max(W / w, H / h)
    part = [(v.width - (W / k) * s) / 2, (v.height - (H / k) * s) / 2, (W / k) * s, (H / k) * s]
  } else if (fit == 'contain') {
    const k = Math.min(W / w, H / h)
    box = [X + (W - w * k) / 2, Y + (H - h * k) / 2, w * k, h * k]
  } else if (fit == 'center') {
    const bw = Math.min(w, W)
    const bh = Math.min(h, H)
    part = [(v.width - bw * s) / 2, (v.height - bh * s) / 2, bw * s, bh * s]
    box = [X + (W - bw) / 2, Y + (H - bh) / 2, bw, bh]
  }
  return api.placeImage(v, { part, box })
}
export const image = (fit, make, sole) => {
  if (!FITS.includes(fit))
    throw new Error('Render Image: the placement "' + fit + '" is not written as an app yet (docs/graph-to-app.md)')
  let v
  const was = lone
  lone = !!sole
  placed = 0
  try {
    v = make(fit)
    if (v == null) throw new Error('No image provided.')
  } catch (e) {
    // What made the picture failed: the flow goes on without it (render).
    failed = failed || e
    return
  } finally {
    lone = was
  }
  if (!isRef(v)) return put(v)
  const r = here()
  if (sole) {
    // Stretched is what the scene does with its app's picture; one of the
    // canvas's size was fitted where it was made.
    const [, , W, H] = own(r)
    const s = scale()
    if (!(fit == 'stretch' || !W || !H || (v.width / s == W && v.height / s == H))) v = place(v, fit, r) || v
    canvas = v
    return
  }
  // In its box already when the fetch that made it was given one (frameosFor).
  if (v.id !== placed) v = place(v, fit, r)
  if (v == null) throw new Error('Render Image: the picture could not be placed in the canvas')
  photo(v)
}
`,
  },
  split: {
    needs: ['paint', 'read'],
    code: `// Split: a grid of cells, each a room of the one the node is in and the flow
// that draws there (apps/render/split: its margins, gaps and ratios, a cell's
// size a whole number of the panel's pixels and the last one what is left).
const numbers = (text) => (text == null || text === '' ? [] : String(text).split(' ').map(parseFloat))
const whole_ = (x) => (x < 0 ? -Math.round(-x) : Math.round(x))
const within = (x, a, b) => Math.max(a, Math.min(x, b))
const shares = (text, count, room) => {
  const given = numbers(text)
  let ratios = []
  for (let i = 0; i < count; i++) ratios.push(given.length ? given[i % given.length] : 1)
  let total = ratios.reduce((a, b) => a + b, 0)
  if (total == 0) {
    ratios = ratios.map(() => 1)
    total = count
  }
  const sizes = ratios.map((ratio) => whole_((room * ratio) / total))
  sizes[count - 1] = whole_(room) - (sizes.reduce((a, b) => a + b, 0) - sizes[count - 1])
  return sizes
}
export const split = (c, cells, other) => {
  const rows = read(c.rows, 'i', 1)
  const columns = read(c.columns, 'i', 1)
  if (rows <= 0 || columns <= 0) throw new Error('Grid: Invalid ' + (rows <= 0 ? 'rows' : 'columns') + ' value')
  const k = app.frame.scale || 1
  const [X, Y, W, H] = here()
  const m = numbers(c.margin).map((n) => n * k)
  const g = numbers(c.gap).map((n) => n * k)
  const top_ = m[0] ?? 0
  const right = m[1] ?? top_
  const bottom = m[2] ?? top_
  const left = m[3] ?? right
  const gapX = g[0] ?? 0
  const gapY = g[1] ?? gapX
  const widths = shares(c.width_ratios, columns, W - left - right - (columns - 1) * gapX)
  const heights = shares(c.height_ratios, rows, H - top_ - bottom - (rows - 1) * gapY)
  let y = top_
  for (let row = 0; row < rows; row++) {
    let x = left
    for (let column = 0; column < columns; column++) {
      const flow = cells[row + ',' + column] || other
      if (flow) {
        const vx = within(whole_(x), 0, Math.max(0, W - 1))
        const vy = within(whole_(y), 0, Math.max(0, H - 1))
        inside([X + vx, Y + vy, within(widths[column], 1, W - vx), within(heights[row], 1, H - vy)], row * columns + column, flow)
      }
      x += widths[column] + gapX
    }
    y += heights[row] + gapY
  }
}
`,
  },
  fill: {
    needs: ['paint', 'read'],
    code: `// Render Color: its room filled.
export const fill = (c) => put({ fill: read(c.color, 's', '#ffffff') })
`,
  },
  gradient: {
    needs: ['paint', 'read'],
    code: `// Render Gradient: its room filled from one color to the other along an
// angle (apps/render/gradient: the line through the middle, as long as the diagonal).
export const gradient = (c) => {
  const [, , w, h] = own(here())
  const rad = (read(c.angle, 'f', 45) * Math.PI) / 180
  const dx = (Math.cos(rad) * Math.sqrt(w * w + h * h)) / 2
  const dy = (Math.sin(rad) * Math.sqrt(w * w + h * h)) / 2
  put(
    api.svg(
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '"><defs>' +
      '<linearGradient id="a" gradientUnits="userSpaceOnUse" x1="' + (w / 2 - dx) + '" y1="' + (h / 2 - dy) + '" x2="' + (w / 2 + dx) + '" y2="' + (h / 2 + dy) + '">' +
      '<stop offset="0" stop-color="' + read(c.startColor, 's', '#800080') + '"/><stop offset="1" stop-color="' + read(c.endColor, 's', '#ffc0cb') + '"/>' +
      '</linearGradient></defs><rect width="' + w + '" height="' + h + '" fill="url(#a)"/></svg>'
    )
  )
}
`,
  },
  svg: {
    needs: ['paint', 'read'],
    code: `// Render SVG: its markup (or a data: URL of it), drawn at the size of its room.
export const svg = (c) => {
  let text = read(c.svg, 's', '')
  if (text.startsWith('data:')) {
    const comma = text.indexOf(',')
    if (comma < 0) throw new Error('Invalid data URL.')
    text = /;base64/.test(text.slice(0, comma)) ? atob(text.slice(comma + 1)) : decodeURIComponent(text.slice(comma + 1))
  }
  if (!text) throw new Error('No SVG provided.')
  put(api.svg(text))
}
`,
  },
  text: {
    needs: ['paint', 'read'],
    code: `// Render Text: the node's text as the app's own, in its room (apps/render/text:
// its padding, alignment, size, colors, the line around its letters and its
// caret styling). A new drawing, not the Text app's pixels: the UI layer sets
// it. \`overflow: fit-bounds\` is the text made smaller, as the Text app looked
// for the size, until frameos.measure says it fits; what it came to is kept
// for the next render of the same text in the same room.
const fitted = {}
// The text as rows of runs of one style each (utils/text.nim toTypeset).
const runs = (raw, base, rich) => {
  const rows = [[]]
  let style = base
  for (const part of rich ? raw.split(/(\\^\\([^)]*\\))/) : [raw]) {
    const tag = rich ? /^\\^\\(([^)]*)\\)$/.exec(part) : null
    if (tag) {
      for (const word of tag[1].split(',').map((w) => w.trim())) {
        if (word[0] == '#') style = { ...style, color: word }
        else if (word !== '' && isFinite(+word)) style = { ...style, size: +word }
        else if (word == 'underline' || word == 'no-underline') style = { ...style, underline: word == 'underline' }
        else if (word == 'strikethrough' || word == 'no-strikethrough') style = { ...style, strike: word == 'strikethrough' }
        else if (word == 'reset') style = { ...base, font: style.font }
        else if (word.endsWith('.ttf')) style = { ...style, font: word }
      }
      continue
    }
    // A line with nothing on it is as tall as the style its line break is in.
    part.split('\\n').forEach((line, i) => {
      if (i > 0) {
        if (!rows[rows.length - 1].length) rows[rows.length - 1].push({ ...style, text: '\\xa0' })
        rows.push([])
      }
      // The UI layer folds spaces as HTML does: a line's first ones and every
      // second of a run are kept. A later style's first space is left to it:
      // kept, it would not break, and where the line ends before it both it
      // and the space before it would stand in the line's width.
      const row = rows[rows.length - 1]
      const kept = line.replace(row.length ? /  +/g : /^ +|  +/g, (m) => m.replace(/ ( ?)/g, '\\xa0$1'))
      if (kept) row.push({ ...style, text: kept })
    })
  }
  return rows
}
export const text = (id, c) => {
  // What is no text is its JSON, as a field of text holds it (values.nim).
  const raw = c.text === undefined ? '' : typeof c.text == 'string' ? c.text : JSON.stringify(c.text)
  if (!raw) return
  const [, , W, H] = own(here())
  const pad = read(c.padding, 'f', 10)
  const size = read(c.fontSize, 'f', 32) > 0 ? read(c.fontSize, 'f', 32) : 1
  const line = read(c.borderWidth, 'i', 2)
  const position = read(c.position, 's', 'center')
  const vertical = read(c.vAlign, 's', 'middle') || position
  const base = { size, color: read(c.fontColor, 's', '#ffffff'), font: read(c.font, 's', ''), underline: false, strike: false }
  const rows = runs(raw, base, read(c.richText, 's', 'disabled') == 'basic-caret')
  const px = (n) => 'text-[' + Math.max(1, +n.toFixed(2)) + 'px]'
  const look = (run, k) =>
    px(run.size * k) + ' text-[' + run.color + ']' + (run.font ? ' font-[' + run.font + ']' : '') +
    (run.underline ? ' underline' : '') + (run.strike ? ' line-through' : '')
  const tallest = (row) => Math.max(...row.map((run) => run.size))
  const block = (k) =>
    el(
      (/right/.test(position) ? 'text-right ' : /left/.test(position) ? 'text-left ' : 'text-center ') +
        'leading-[1.149] ' + px(size * k) +
        (outline(line * k) ? ' stroke-[' + outline(line * k) + 'px] stroke-[' + read(c.borderColor, 's', '#000000') + ']' : ''),
      // The Text app's lines stood a line's own height under the one before
      // (pixie's typeset); the UI layer's stand as CSS has them, each in a
      // box of its height. After a line of another size that is apart by
      // what a line has under its letters, 0.203 of the size in the built-in
      // face.
      rows.map((row, i) =>
        el(
          i ? at('mt', +(0.203 * k * (tallest(row) - tallest(rows[i - 1]))).toFixed(2)) : '',
          row.map((run) => ({ type: 'span', props: { className: look(run, k), children: run.text } }))
        )
      )
    )
  const w = Math.max(1, W - 2 * pad)
  const h = Math.max(1, H - 2 * pad)
  let k = 1
  if (read(c.overflow, 's', 'fit-bounds') != 'visible' && typeof api.measure == 'function') {
    const key = w + 'x' + h + ':' + JSON.stringify(c)
    if (fitted[id] && fitted[id][0] == key) k = fitted[id][1]
    else {
      // Every word whole on a line, where they can be at 40 % of the size: a
      // word a row, as tall set into the room's width as set with all the
      // room there is. Only words that may be too wide are measured (a
      // letter taken for 0.75 of its size at most).
      const words = []
      for (const row of rows)
        for (const run of row) for (const word of run.text.split(/\\s+|(?<=-)/)) if (word) words.push({ ...run, text: word })
      const breaks = (k) => {
        const wide = words.filter((word) => word.text.length * word.size * k * 0.75 > w)
        if (!wide.length) return false
        const rows = el('leading-[1.149]', wide.map((word) => el(look(word, k), word.text)))
        return api.measure(rows, { width: w }).height > api.measure(rows, { width: 100000 }).height + 0.5
      }
      const wholeWords = !breaks(0.4)
      // What the Text app held against the box is where the text ends in it:
      // its height from the top, the box's own height at the bottom (text
      // too tall for a box it stands at the bottom of is not made smaller,
      // and the first size its words fit at is taken), between the two in
      // the middle.
      const ends = (tall) => (/top/.test(vertical) ? tall : /bottom/.test(vertical) ? h : (h + tall) / 2)
      let big = 0
      let small = 0
      let now = size
      for (let i = 0; i < 100; i++) {
        const tall = ends(api.measure(block(now / size), { width: w }).height)
        if (tall > h || (wholeWords && breaks(now / size))) {
          if (now < 2) break
          big = now
          now = small > 0 ? (big + small) / 2 : big / 2
          continue
        }
        if (big == 0 || h - tall < 1) break
        small = now
        if (big - small < 0.5) break
        now = (big + small) / 2
      }
      k = now / size
      fitted[id] = [key, k]
    }
  }
  const x = read(c.offsetX, 'f', 0)
  const y = read(c.offsetY, 'f', 0)
  put(
    el(
      'w-full h-full flex flex-col p-[' + pad + 'px] ' +
        (/top/.test(vertical) ? 'justify-start' : /bottom/.test(vertical) ? 'justify-end' : 'justify-center'),
      x || y ? el('relative ' + at('left', x) + ' ' + at('top', y), block(k)) : block(k)
    )
  )
}
// The line around the letters, in whole pixels outside them: the Text app
// stroked their outlines on a host (half the width is outside) and grew them
// by the whole width on a device.
const outline = (n) => (n > 0 ? Math.min(8, app.frame.embedded ? Math.max(1, Math.ceil(n)) : Math.round(n / 2)) : 0)
`,
  },
  xml: {
    needs: ['paint'],
    code: `// SVG markup read into elements: for a UI that holds, in one of its rooms, an
// SVG an app answered as text.
const xml = (text) => {
  const root = { type: 'svg', props: { children: [] } }
  const open = [root]
  const plain = (s) =>
    s.replace(/&(#x?[0-9a-f]+|\\w+);/gi, (m, e) =>
      e[0] == '#'
        ? String.fromCodePoint(/x/i.test(e[1]) ? parseInt(e.slice(2), 16) : +e.slice(1))
        : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e] ?? m)
    )
  const token = /<!--[\\s\\S]*?-->|<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|<\\/([\\w:-]+)\\s*>|<([\\w:-]+)((?:\\s+[\\w:.-]+(?:\\s*=\\s*(?:"[^"]*"|'[^']*'))?)*)\\s*(\\/?)>|([^<]+)/g
  let m
  while ((m = token.exec(text))) {
    const into = open[open.length - 1]
    if (m[1] != null) into.props.children.push(m[1])
    else if (m[2]) open.length > 1 && open.pop()
    else if (m[3]) {
      const node = { type: m[3], props: { children: [] } }
      m[4].replace(/([\\w:.-]+)(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'))?/g, (all, name, a, b) => {
        node.props[name == 'class' ? 'className' : name] = plain(a ?? b ?? '')
        return ''
      })
      into.props.children.push(node)
      if (!m[5]) open.push(node)
    } else if (m[6] && (m[6].trim() || into.type == 'text' || into.type == 'tspan')) into.props.children.push(plain(m[6]))
  }
  return root.props.children.find((n) => n.type == 'svg') || root
}
`,
  },
  download: {
    needs: ['frameosForP', 'read'],
    code: `// Download Image: the picture at a URL, placed as the image node it feeds says.
export const download = (fit, c) => {
  const was = fitNow
  fitNow = fit || ''
  try {
    const r = fetching(api.fetchImage, read(c.url, 's', ''))
    if (r && r.image) return r.image
    // What could not be downloaded is its error as a picture, as the app answered.
    const detail = (r && r.error) || 'unknown error'
    api.error('An error occurred while downloading the image: ' + detail)
    return errorPicture('An error occurred while downloading the image.\\n' + detail)
  } finally {
    fitNow = was
  }
}
`,
  },
  webText: {
    needs: ['base', 'read'],
    code: `// Download URL: the text at a URL. What could not be had is its error's
// words as the text, as the app answered.
export const webText = (c) => {
  let error
  try {
    const r = api.httpRequest(read(c.url, 's', ''))
    if (r && r.status > 0 && r.status < 400) return r.body || ''
    error = (r && r.error) || 'HTTP ' + ((r && r.status) || 0) + (r && r.body ? ': ' + r.body : '')
  } catch (e) {
    error = said(e)
  }
  api.error(error)
  return error
}
`,
  },
  step: {
    needs: ['base'],
    code: `// A node of a flow whose inputs other nodes make: one that could not be made
// is the node's log line, the node is left out and the flow goes on (the
// program left the field as it was and ran the node).
export const step = (work) => {
  try {
    return work()
  } catch (e) {
    api.error(said(e))
  }
}
`,
  },
  listen: {
    needs: ['base'],
    code: `// An event's flow: what it throws is its log line, and the next listener still runs.
export const listen = (flow) => {
  try {
    flow()
  } catch (e) {
    api.error(said(e))
  }
}
// An event node's filters against the payload (values.nim eventPayloadValueMatches).
export const match = (...want) => {
  const p = context.payload
  for (let i = 0; i < want.length; i += 2) {
    const v = p != null && typeof p == 'object' ? p[want[i]] : undefined
    if (v === undefined || (v !== null && typeof v == 'object' ? JSON.stringify(v) : String(v)) !== want[i + 1]) return false
  }
  return true
}
`,
  },
  cached: {
    needs: ['base'],
    code: `// A node's cache: its value while its seconds, its expression's value and its
// inputs (each when the node keys on it) say it is still good. It goes with
// the interpreter. A picture the runtime holds for one render is never kept.
const kept = {}
export const cached = (id, seconds, expr, key, make) => {
  const k = kept[id]
  const now = Date.now()
  if (
    k &&
    (seconds == null || now <= k.at + seconds * 1000) &&
    (expr === undefined || k.expr === expr) &&
    (key === undefined || k.key === key)
  )
    return k.value
  const value = make()
  if (value != null && value.__frameosType == 'imageRef') delete kept[id]
  else kept[id] = { at: now, expr, key, value }
  return value
}
`,
  },
}

// ---------------------------------------------------------------- reading

/** A JS app of the graph as a module of the app: one a node. */
interface GraphModule {
  name: string
  main: string
  config: any
  scaled: boolean
  category: string
}

interface GraphInput {
  field: string
  source: string
  inline: boolean
  snippet: string
}

interface GraphNode {
  id: string
  /** Its number in what is written: the node's place in the scene, from 1. */
  n: number
  type: string
  keyword: string
  data: any
  /** `data.config` with the targets of its `field/<name>` edges written in. */
  config: Record<string, any>
}

function isObject(value: any): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function lit(value: any): string {
  return JSON.stringify(value === undefined ? null : value)
}

/** scene_compiler.nim `normalizeExpressionSnippet` is the runtime's; a code node's JavaScript as it is kept. */
function codeSnippet(data: any): string {
  if (typeof data.codeJS === 'string') return data.codeJS
  if (typeof data.code === 'string') return data.code
  return ''
}

/** scene_compiler.nim `toJsIdent`. */
function toJsIdent(name: string): string {
  if (!name) return '_'
  let out = ''
  for (let i = 0; i < name.length; i++) {
    const ch = name.charAt(i)
    if (/[A-Za-z_$]/.test(ch) || (i > 0 && /[0-9]/.test(ch))) out += ch
    else out += i === 0 ? '__' : '_'
  }
  return out
}

/** values.nim `eventFilterValue`. */
function filterValue(value: any): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (value === null) return 'null'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/** An app's config.json, when it is one (an object). */
function appConfig(app: any): any {
  const text = isObject(app) && isObject(app.sources) ? app.sources['config.json'] : undefined
  if (typeof text !== 'string') return {}
  try {
    const parsed = JSON.parse(text)
    return isObject(parsed) ? parsed : {}
  } catch (e) {
    return {}
  }
}

function addInput(table: Record<string, GraphInput[]>, target: string, input: GraphInput): void {
  const list = table[target] || (table[target] = [])
  for (let i = 0; i < list.length; i++) {
    const had = list[i] as GraphInput
    if (had.field === input.field && had.inline === input.inline) {
      list[i] = input
      return
    }
  }
  list.push(input)
}

// ---------------------------------------------------------------- writing

export function graphToApp(scene: any): GraphToAppResult {
  const problems: GraphToAppProblem[] = []
  const notes: string[] = []
  const fail = (node: GraphNode | null, message: string): void => {
    // An app by its keyword, any other node by its type ('' and "graph" for the scene itself).
    problems.push({
      node: node ? node.id : '',
      kind: !node ? 'graph' : node.type === 'app' ? node.keyword : node.type,
      message,
    })
  }
  const rawNodes: any[] = isObject(scene) && Array.isArray(scene.nodes) ? scene.nodes : []
  const rawEdges: any[] = isObject(scene) && Array.isArray(scene.edges) ? scene.edges : []
  if (rawNodes.length === 0) {
    fail(null, 'The scene has no nodes: there is no graph to write as an app.')
    return { scene: null, problems, notes }
  }
  const ownApps: Record<string, any> = isObject(scene.apps) ? scene.apps : {}
  const isOwn = (keyword: string): boolean =>
    Object.prototype.hasOwnProperty.call(ownApps, keyword) &&
    isObject(ownApps[keyword]) &&
    isObject(ownApps[keyword].sources)

  // The nodes and the edges, read as scene_compiler.nim `sceneGraph` reads them.
  const nodes: GraphNode[] = []
  const byId: Record<string, GraphNode> = {}
  /** A node there is: by an id read off `byId` or an edge that was checked. */
  const nodeOf = (id: string): GraphNode => byId[id] as GraphNode
  rawNodes.forEach((raw, i) => {
    const data = isObject(raw) && isObject(raw.data) ? raw.data : {}
    const node: GraphNode = {
      id: String(raw && raw.id),
      n: i + 1,
      type: String((raw && raw.type) || ''),
      keyword: String(data.keyword || ''),
      data,
      config: isObject(data.config) ? { ...data.config } : {},
    }
    nodes.push(node)
    byId[node.id] = node
  })
  const next: Record<string, string> = {}
  const appInputs: Record<string, GraphInput[]> = {}
  const codeInputs: Record<string, GraphInput[]> = {}
  for (const edge of rawEdges) {
    if (!isObject(edge)) continue
    const sh = String(edge.sourceHandle || '')
    const th = String(edge.targetHandle || '')
    const source = String(edge.source)
    const target = String(edge.target)
    if (sh === 'next' && th === 'prev') {
      next[source] = target
    } else if (th.startsWith('fieldInput/') || th.startsWith('codeField/')) {
      const input: GraphInput = { field: String(th.split('/')[1]), source, inline: false, snippet: '' }
      if (sh.startsWith('code/')) {
        input.inline = true
        input.snippet = sh.slice(5)
      } else if (sh !== 'fieldOutput' && sh !== 'stateOutput') {
        continue
      }
      addInput(th[0] === 'f' ? appInputs : codeInputs, target, input)
    } else if (sh.startsWith('field/') && th === 'prev' && byId[source]) {
      byId[source].config[sh.slice(6)] = target
    }
  }
  // Wired inputs first, then the inline ones; one whose producer is gone is skipped.
  const ordered = (inputs: GraphInput[] | undefined): GraphInput[] => {
    const list = inputs || []
    return list.filter((i) => !i.inline && byId[i.source]).concat(list.filter((i) => i.inline))
  }

  /**
   * Whether the scene draws more than one picture of an app's own: a split, a
   * built-in app that draws, a scene, a download, a second image node. Its
   * helpers are the painter's (a room each, what was drawn kept in order);
   * any other scene gets the few lines that return its one picture, and no
   * text to parse at every start for what it never draws.
   */
  const painted =
    nodes.filter((node) => node.type === 'app' && node.keyword === 'render/image').length > 1 ||
    nodes.some(
      (node) =>
        node.type === 'scene' ||
        (node.type === 'app' &&
          (node.keyword === 'data/downloadImage' ||
            (node.keyword !== 'render/image' && DRAWING.indexOf(node.keyword) >= 0)))
    )

  const used: Record<string, boolean> = {}
  /** Marks a piece of the helpers as needed; the name to call it by (`name` when the piece exports several). */
  const use = (piece: string, name?: string): string => {
    if (!used[piece]) {
      used[piece] = true
      for (const dep of (HELPERS[piece] as Helper).needs) use(dep)
    }
    return 'G.' + (name || piece)
  }
  use('base')

  const fieldTypes: Record<string, string> = {}
  for (const field of Array.isArray(scene.fields) ? scene.fields : []) {
    if (isObject(field) && typeof field.name === 'string') fieldTypes[field.name] = String(field.type || 'string')
  }

  // ---- the graph's own apps, each a module under apps/
  const files: Record<string, string> = {}
  const imports: string[] = []
  const folderCount: Record<string, number> = {}
  const modules: Record<string, GraphModule> = {}
  /** The module of a node that has one. */
  const mod = (id: string): GraphModule => modules[id] as GraphModule
  for (const node of nodes) {
    if (node.type !== 'app' || !isOwn(node.keyword)) continue
    const sources: Record<string, any> = ownApps[node.keyword].sources
    const main = MAIN_FILES.find((name) => typeof sources[name] === 'string')
    if (!main) {
      fail(node, `The app "${node.keyword}" has no app.ts, app.js, app.tsx or app.jsx.`)
      continue
    }
    const base = toJsIdent(node.keyword)
    const count = (folderCount[base] = (folderCount[base] || 0) + 1)
    const name = count === 1 ? base : `${base}_${count}`
    const config = appConfig(ownApps[node.keyword])
    modules[node.id] = { name, main, config, scaled: main.endsWith('x'), category: String(config.category || '') }
    const texts = Object.keys(sources).filter((file) => CODE_FILE.test(file) && typeof sources[file] === 'string')
    // `frameos` as this module's own (frameosFor), where its code places a picture or remembers.
    const own = texts.some((file) => /\b(fetchImage|loadAssetImage|remember|recall)\s*\(/.test(sources[file]))
    for (const file of Object.keys(sources)) {
      let text = sources[file]
      if (file === 'config.json' || typeof text !== 'string') continue
      if (own && CODE_FILE.test(file) && /\bframeos\b/.test(text)) {
        if (
          /\b(const|let|var|function|class)\s+frameos\b|\bas\s+frameos\b|\{[^}]*\bframeos\b[^}]*\}\s*from\b/.test(text)
        ) {
          fail(node, `${node.keyword}/${file} declares its own "frameos": the module cannot be given the graph's.`)
          continue
        }
        const up = '../'.repeat(file.split('/').length + 1)
        text = `import { frameosFor as __frameosFor } from '${up}graph';const frameos = __frameosFor(${node.n});` + text
        use(painted ? 'frameosForP' : 'frameosFor')
        const note = `apps/${name}: its files start with one line that gives it the graph's \`frameos\` (the image node's placement for a picture it fetches, values it remembers kept apart).`
        if (notes.indexOf(note) < 0) notes.push(note)
      }
      files[`apps/${name}/${file}`] = text
    }
    imports.push(`import * as ${name} from './apps/${name}/${main.replace(CODE_FILE, '')}'`)
  }
  // An app.tsx: a UI is laid out at the render scale, which is what sizes a Text node's letters.
  const scaled =
    Object.keys(modules).some((id) => mod(id).scaled) ||
    nodes.some((node) => node.type === 'app' && node.keyword === 'render/text')

  // ---- what each node is, as code
  let body: string[] = []
  const valueNodes: Record<string, boolean> = {}
  const flowNodes: Record<string, boolean> = {}
  const label = (node: GraphNode): string => {
    const name = typeof node.data.name === 'string' && node.data.name ? `"${node.data.name}" ` : ''
    const what = node.type === 'app' ? node.keyword : node.type + (node.keyword ? ' ' + node.keyword : '')
    return `// ${name}(${what})`.replace(/\n/g, ' ')
  }
  const fn = (name: string, statements: string[]): string =>
    `function ${name}() {\n${statements
      .filter((s) => s)
      .map((s) => '  ' + s)
      .join('\n')}\n}`
  const snippetFn = (snippet: string): string => `(state, args, context) => (\n${snippet}\n)`
  /** The JavaScript for one input's value. */
  const producer = (input: GraphInput): string => {
    if (input.inline) return `${use('inline')}(${snippetFn(input.snippet)})`
    valueNodes[input.source] = true
    return `value_${nodeOf(input.source).n}()`
  }
  /** A node's inputs as an object literal, '' for none. */
  const inputsOf = (list: GraphInput[] | undefined): string => {
    const parts = ordered(list).map((input) => `${lit(input.field)}: ${producer(input)}`)
    return parts.length > 0 ? `{ ${parts.join(', ')} }` : ''
  }
  const over = (base: string, inputs: string): string =>
    !inputs ? base : inputs[0] === '{' ? `{ ...${base}, ${inputs.slice(2)}` : `{ ...${base}, ...${inputs} }`
  /** A flow node's work, left out (and logged) when an input of it throws: only a node with inputs can. */
  const stepped = (work: string, inputs: string): string => (inputs ? `${use('step')}(() => ${work})` : work)
  /** A node's config under its inputs, for work that runs flows of its own: what the node set when an input throws. */
  const steppedConfig = (config: string, inputs: string): string =>
    inputs ? `(${use('step')}(() => (${over(config, inputs)})) || ${config})` : config
  const flowCall = (id: string | undefined): string => {
    if (id === undefined || !byId[id]) return ''
    flowNodes[id] = true
    return `flow_${byId[id].n}()`
  }
  /**
   * `const value_<n> = …`: the node's value from `make(inputs)`, behind its
   * cache when it has one. With a cache that keys on its inputs they are
   * worked out once, for the key and for the value.
   */
  const valueOf = (node: GraphNode, params: string, inputs: string, make: (inputs: string) => string): string => {
    const cache = isObject(node.data.cache) ? node.data.cache : {}
    if (cache.enabled !== true) return `const value_${node.n} = (${params}) => ${make(inputs)}`
    let seconds = 'null'
    if (cache.durationEnabled === true) {
      const given = Number(cache.duration)
      const none = cache.duration === undefined || cache.duration === null || cache.duration === '' || isNaN(given)
      seconds = String(none ? 60 : given)
    }
    const expression = cache.expressionEnabled === true ? String(cache.expression || '').trim() : ''
    const expr = expression ? `JSON.stringify(${use('inline')}(${snippetFn(expression)}))` : 'undefined'
    if (cache.inputEnabled === true && inputs) {
      return (
        `const value_${node.n} = (${params}) => {\n  const inputs = ${inputs}\n` +
        `  return ${use('cached')}(${node.n}, ${seconds}, ${expr}, JSON.stringify(inputs), () => ${make('inputs')})\n}`
      )
    }
    return `const value_${node.n} = (${params}) => ${use('cached')}(${node.n}, ${seconds}, ${expr}, undefined, () => ${make(inputs)})`
  }

  /** A module's static config: its config.json defaults under what the node set (app_runtime.nim runtimeConfigFromNode). */
  const moduleConfig = (node: GraphNode): string => {
    const config = mod(node.id).config
    const values: Record<string, any> = {}
    const types: Record<string, string> = {}
    const declared: Record<string, string> = {}
    for (const field of Array.isArray(config.fields) ? config.fields : []) {
      if (!isObject(field) || typeof field.name !== 'string' || !field.name) continue
      if (Object.prototype.hasOwnProperty.call(declared, field.name)) continue
      const type = String(field.type || '')
      declared[field.name] = type
      if (Object.prototype.hasOwnProperty.call(field, 'value')) {
        values[field.name] = field.value
        if (type) types[field.name] = type
      }
    }
    for (const key of Object.keys(node.config)) {
      values[key] = node.config[key]
      if (declared[key]) types[key] = declared[key]
    }
    // A string in a field that holds text is that string already.
    for (const key of Object.keys(types)) {
      if (
        typeof values[key] === 'string' &&
        ['integer', 'float', 'boolean', 'json', 'color'].indexOf(String(types[key])) < 0
      )
        delete types[key]
    }
    return Object.keys(types).length > 0 ? `${use('config')}(${lit(values)}, ${lit(types)})` : lit(values)
  }
  /** `G.node(...)`: the app object for a call of this module, with this config. */
  const moduleApp = (node: GraphNode, config: string, same = false): string => {
    const name = lit(String(node.data.name || node.keyword))
    return `${use('node', same ? 'sameNode' : 'node')}(${node.n}, ${name}, ${lit(mod(node.id).category)}, ${config})`
  }
  const moduleContext = (node: GraphNode): string =>
    scaled && !mod(node.id).scaled ? `, ${use(painted ? 'panelP' : 'panel', 'panel')}()` : ''

  /** Whether the pass being written has one node that draws: its picture is the scene's as it comes. */
  let sole = true
  const draws = (node: GraphNode): boolean =>
    node.type === 'scene' || (node.type === 'app' && !modules[node.id] && DRAWING.indexOf(node.keyword) >= 0)
  /** What a built-in node that draws does not take as an app yet. */
  const plainOnly = (node: GraphNode, isValue: boolean): void => {
    if (isValue) fail(node, `${node.keyword} used for its value (a picture handed on): not written as an app yet.`)
    const into = node.config.inputImage
    if (
      (into !== undefined && into !== '' && into !== null) ||
      (appInputs[node.id] || []).some((i) => i.field === 'inputImage')
    )
      fail(node, `${node.keyword} into a picture of its own (inputImage): not written as an app yet.`)
  }
  const emit = (node: GraphNode): void => {
    const lines: string[] = [label(node)]
    const isValue = valueNodes[node.id] === true
    const isFlow = flowNodes[node.id] === true
    const after = (): string => flowCall(next[node.id])
    if (node.type === 'state') {
      const type = lit(fieldTypes[node.keyword] || 'string')
      lines.push(`const value_${node.n} = () => ${use('typed')}(${type}, G.app.state[${lit(node.keyword)}])`)
      if (isFlow) lines.push(fn(`flow_${node.n}`, [after()]))
    } else if (node.type === 'code') {
      const names: string[] = []
      for (const arg of Array.isArray(node.data.codeArgs) ? node.data.codeArgs : []) {
        if (isObject(arg) && typeof arg.name === 'string' && arg.name && names.indexOf(arg.name) < 0)
          names.push(arg.name)
      }
      for (const input of codeInputs[node.id] || []) if (names.indexOf(input.field) < 0) names.push(input.field)
      const idents: string[] = []
      let header = ''
      for (const name of names) {
        // These would shadow what the code is handed, and never did.
        if (
          ['state', 'args', 'context', 'console', 'getargor', 'parsets', 'format', 'now'].indexOf(name.toLowerCase()) >=
          0
        )
          continue
        const ident = toJsIdent(name)
        if (idents.indexOf(ident) >= 0) continue
        idents.push(ident)
        header += `  const ${ident} = args[${lit(name)}]\n`
      }
      const outputs = Array.isArray(node.data.codeOutputs) ? node.data.codeOutputs : []
      const declared = outputs.find((o: any) => isObject(o) && typeof o.name === 'string' && o.name)
      const type = declared && TYPED.indexOf(String(declared.type || '')) >= 0 ? String(declared.type) : ''
      lines.push(
        `const code_${node.n} = (state, args, context) => {\n${header}  return (\n${codeSnippet(node.data)}\n  )\n}`
      )
      const inputs = inputsOf(codeInputs[node.id])
      lines.push(valueOf(node, '', inputs, (given) => `${use('code')}(${lit(type)}, code_${node.n}, ${given || '{}'})`))
      if (isFlow) {
        lines.push(
          fn(`flow_${node.n}`, [stepped(`G.code(${lit(type)}, code_${node.n}, ${inputs || '{}'})`, inputs), after()])
        )
      }
    } else if (node.type === 'dispatch') {
      const inputs = inputsOf(appInputs[node.id])
      const send = stepped(`frameos.dispatch(${lit(node.keyword)}, ${over(lit(node.config), inputs)})`, inputs)
      if (isValue) lines.push(`const value_${node.n} = () => ${send}`)
      if (isFlow) lines.push(fn(`flow_${node.n}`, [send, after()]))
    } else if (node.type === 'app' && modules[node.id]) {
      const module = mod(node.id)
      const inputs = inputsOf(appInputs[node.id])
      lines.push(`const config_${node.n} = ${moduleConfig(node)}`)
      lines.push(
        valueOf(
          node,
          'fit',
          inputs,
          (given) =>
            `${use('node', 'call')}(${module.name}, 'get', ${moduleApp(node, over(`config_${node.n}`, given))}, fit${moduleContext(node)})`
        )
      )
      if (isFlow) {
        // A node after an event: its run().
        if (module.category === 'render') {
          fail(
            node,
            `The app "${node.keyword}" draws from a flow (run() in the category "render"): not written as an app yet.`
          )
        }
        const a = moduleApp(node, over(`config_${node.n}`, inputs))
        lines.push(
          fn(`flow_${node.n}`, [
            stepped(`G.call(${module.name}, 'run', ${a}, ''${moduleContext(node)})`, inputs),
            after(),
          ])
        )
      }
    } else if (node.type === 'app' && node.keyword === 'render/image') {
      if (isValue) fail(node, 'Render Image used for its value (a picture handed on): not written as an app yet.')
      let picture = '() => null'
      let fit = lit(
        typeof node.config.placement === 'string' && node.config.placement ? node.config.placement : 'cover'
      )
      for (const input of ordered(appInputs[node.id])) {
        if (input.field === 'image' && input.inline) picture = `() => ${producer(input)}`
        else if (input.field === 'image') {
          // The node that makes the picture is told the placement (helpers `call`).
          valueNodes[input.source] = true
          picture = `value_${nodeOf(input.source).n}`
        } else if (input.field === 'placement') fit = `${use('typed')}('string', ${producer(input)})`
        else fail(node, `Render Image with its "${input.field}" wired: not written as an app yet.`)
      }
      if (fit[0] === '"' && FITS.indexOf(JSON.parse(fit)) < 0) {
        fail(node, `Render Image with the placement ${fit}: not written as an app yet.`)
      }
      for (const key of ['offsetX', 'offsetY']) {
        if (node.config[key] !== undefined && Number(node.config[key]) !== 0) {
          fail(node, `Render Image with ${key}: not written as an app yet.`)
        }
      }
      const blend = node.config.blendMode
      if (blend !== undefined && blend !== 'normal' && blend !== '') {
        fail(node, `Render Image with the blend mode "${blend}": not written as an app yet.`)
      }
      const into = node.config.inputImage
      if (into !== undefined && into !== '' && into !== null) {
        fail(node, 'Render Image into a picture of its own (inputImage): not written as an app yet.')
      }
      const place = painted
        ? `${use('imageP', 'image')}(${fit}, ${picture}${sole ? ', true' : ''})`
        : `${use('image')}(${fit}, ${picture})`
      lines.push(fn(`flow_${node.n}`, [place, after()]))
    } else if (node.type === 'app' && LOGIC_APPS.indexOf(node.keyword) >= 0) {
      if (isValue) fail(node, `${node.keyword} used for a value: it has none.`)
      const inputs = inputsOf(appInputs[node.id])
      const c = over(lit(node.config), inputs)
      const run: string[] = []
      if (node.keyword === 'logic/ifElse') {
        const thenFlow = flowCall(typeof node.config.thenNode === 'string' ? node.config.thenNode : undefined)
        const elseFlow = flowCall(typeof node.config.elseNode === 'string' ? node.config.elseNode : undefined)
        run.push(`const c = ${steppedConfig(lit(node.config), inputs)}`)
        run.push(`if (${use('read')}(c.condition, 'b', true)) {\n    ${thenFlow}\n  } else {\n    ${elseFlow}\n  }`)
      } else if (node.keyword === 'logic/breakIfRendering') {
        run.push(`${use('breakIfRendering')}()`)
      } else if (node.keyword === 'logic/nextSleepDuration') {
        run.push(stepped(`${use('nextSleep')}(${c})`, inputs))
      } else {
        run.push(stepped(`${use('setAsState')}(${c})`, inputs))
      }
      run.push(after())
      lines.push(fn(`flow_${node.n}`, run))
    } else if (node.type === 'app' && DATA_APPS.indexOf(node.keyword) >= 0) {
      const inputs = inputsOf(appInputs[node.id])
      let make = ''
      if (node.keyword === 'data/log') {
        make = `const make_${node.n} = (c) => {\n  const x = ${use('read')}(c.inputJson, 'j', null)\n  if (x != null) frameos.log(x)\n  return x\n}`
      } else if (node.keyword === 'data/parseJson') {
        make =
          `const make_${node.n} = (c) => {\n  try {\n    return JSON.parse(${use('read')}(c.text, 's', ''))\n  } catch (e) {\n` +
          "    throw new Error('Failed to parse JSON: ' + e.message)\n  }\n}"
      } else {
        make =
          `const make_${node.n} = (c) =>\n  JSON.stringify(${use('read')}(c.json, 'j', null), null, ` +
          "G.read(c.prettify, 'b', true) ? G.read(c.ident, 'i', 2) : 0)"
      }
      lines.push(make)
      lines.push(valueOf(node, '', inputs, (given) => `make_${node.n}(${over(lit(node.config), given)})`))
      if (isFlow) lines.push(fn(`flow_${node.n}`, [stepped(`value_${node.n}()`, inputs), after()]))
    } else if (node.type === 'app' && node.keyword === 'render/split') {
      plainOnly(node, isValue)
      const cells: string[] = []
      const config: Record<string, any> = {}
      let other = 'null'
      for (const key of Object.keys(node.config)) {
        const cell = CELL.exec(key)
        const target = typeof node.config[key] === 'string' ? flowCall(node.config[key]).slice(0, -2) : ''
        if (cell) {
          if (target) cells.push(`'${Number(cell[1]) - 1},${Number(cell[2]) - 1}': ${target}`)
        } else if (key === 'render_function') {
          if (target) other = target
        } else config[key] = node.config[key]
      }
      const c = steppedConfig(lit(config), inputsOf(appInputs[node.id]))
      lines.push(fn(`flow_${node.n}`, [`${use('split')}(${c}, { ${cells.join(', ')} }, ${other})`, after()]))
    } else if (
      node.type === 'app' &&
      ['render/text', 'render/color', 'render/gradient', 'render/svg'].indexOf(node.keyword) >= 0
    ) {
      plainOnly(node, isValue)
      const inputs = inputsOf(appInputs[node.id])
      const c = over(lit(node.config), inputs)
      if (node.keyword === 'render/svg') {
        for (const key of ['offsetX', 'offsetY']) {
          if (node.config[key] !== undefined && Number(node.config[key]) !== 0)
            fail(node, `Render SVG with ${key}: not written as an app yet.`)
        }
        const blend = node.config.blendMode
        if (blend !== undefined && blend !== 'normal' && blend !== '')
          fail(node, `Render SVG with the blend mode "${blend}": not written as an app yet.`)
      }
      const call =
        node.keyword === 'render/text'
          ? `${use('text')}(${node.n}, ${c})`
          : `${use(node.keyword === 'render/color' ? 'fill' : node.keyword.slice(7))}(${c})`
      lines.push(fn(`flow_${node.n}`, [stepped(call, inputs), after()]))
    } else if (node.type === 'app' && node.keyword === 'data/downloadImage') {
      const key = node.config.metadataStateKey
      if (
        (key !== undefined && key !== '' && key !== null) ||
        (appInputs[node.id] || []).some((i) => i.field === 'metadataStateKey')
      )
        fail(node, 'Download Image with a state key for its metadata: not written as an app yet.')
      const inputs = inputsOf(appInputs[node.id])
      lines.push(valueOf(node, 'fit', inputs, (given) => `${use('download')}(fit, ${over(lit(node.config), given)})`))
      if (isFlow) lines.push(fn(`flow_${node.n}`, [after()]))
    } else if (node.type === 'app' && node.keyword === 'data/downloadUrl') {
      const inputs = inputsOf(appInputs[node.id])
      lines.push(valueOf(node, '', inputs, (given) => `${use('webText')}(${over(lit(node.config), given)})`))
      if (isFlow) lines.push(fn(`flow_${node.n}`, [stepped(`value_${node.n}()`, inputs), after()]))
    } else if (node.type === 'scene') {
      if (isValue) fail(node, 'A scene node used for its value (a picture handed on): not written as an app yet.')
      // A scene inside this one is a <Scene>: what the node's config gave it are its props.
      const inputs = inputsOf(appInputs[node.id])
      const props = over(lit({ ...node.config, id: node.keyword }), inputs)
      lines.push(
        fn(`flow_${node.n}`, [stepped(`${use('paint', 'put')}({ type: 'Scene', props: ${props} })`, inputs), after()])
      )
    } else if (node.type === 'app') {
      fail(node, `The built-in app ${node.keyword} is not written as an app yet.`)
    } else if (node.type === 'event') {
      fail(node, 'An event node in the middle of a flow: event nodes start flows.')
    } else {
      fail(node, `A node of the type "${node.type}" has no way to be written as an app.`)
    }
    body.push(lines.join('\n'))
  }

  // ---- the listeners: where every flow starts
  const listeners: Record<string, GraphNode[]> = {}
  for (const node of nodes) {
    if (node.type === 'event') (listeners[node.keyword] || (listeners[node.keyword] = [])).push(node)
  }
  const starts: Record<string, string[]> = {}
  for (const event of Object.keys(listeners)) {
    starts[event] = []
    for (const node of listeners[event] || []) {
      const first = next[node.id]
      if (first === undefined || !byId[first]) continue
      const want: string[] = []
      let hasLabel = false
      for (const key of Object.keys(node.config)) {
        const expected = filterValue(node.config[key])
        if (expected.length > 0) {
          if (key === 'label') hasLabel = true
          want.push(lit(key), lit(expected))
        }
      }
      const labelFilter = filterValue(node.data.label)
      if (labelFilter.length > 0 && !hasLabel) want.push(lit('label'), lit(labelFilter))
      const test = want.length > 0 ? `if (${use('listen', 'match')}(${want.join(', ')})) ` : ''
      // A render's flow throws to the scene, which paints why; any other event's is its log line.
      starts[event].push(
        test + (event === 'render' ? flowCall(first) : `${use('listen')}(${flowCall(first).slice(0, -2)})`)
      )
    }
  }
  // Every node a flow or an input reaches is written, until writing them
  // reaches no more: a node nothing reaches never ran. What a node is used
  // for (its value, a flow, both) is known only at the end, so the last pass
  // is the one kept.
  const emitted: Record<string, boolean> = {}
  const before = problems.length
  let reached = -1
  while (reached !== Object.keys(valueNodes).length + Object.keys(flowNodes).length) {
    reached = Object.keys(valueNodes).length + Object.keys(flowNodes).length
    body = []
    problems.length = before
    sole = nodes.filter((node) => flowNodes[node.id] && draws(node)).length <= 1
    for (const node of nodes) {
      if (valueNodes[node.id] || flowNodes[node.id]) {
        emitted[node.id] = true
        emit(node)
      }
    }
  }
  // Data that feeds itself, and a flow that comes back to where it was: the
  // program guards both at run time; written out they would never end.
  const loops = (edgesOf: (id: string) => string[]): string | null => {
    const state: Record<string, number> = {}
    const visit = (id: string): string | null => {
      if (state[id] === 2) return null
      if (state[id] === 1) return id
      state[id] = 1
      for (const to of edgesOf(id)) {
        if (!byId[to]) continue
        const found = visit(to)
        if (found !== null) return found
      }
      state[id] = 2
      return null
    }
    for (const node of nodes) {
      if (!emitted[node.id]) continue
      const found = visit(node.id)
      if (found !== null) return found
    }
    return null
  }
  const dataLoop = loops((id) =>
    (appInputs[id] || [])
      .concat(codeInputs[id] || [])
      .filter((i) => !i.inline)
      .map((i) => i.source)
  )
  if (dataLoop !== null)
    fail(nodeOf(dataLoop), 'This node is fed, through its inputs, by itself: not written as an app.')
  const flowLoop = loops((id) => {
    const to: string[] = []
    if (next[id] !== undefined) to.push(next[id])
    const node = byId[id]
    if (node && node.keyword === 'logic/ifElse') {
      for (const key of ['thenNode', 'elseNode']) if (typeof node.config[key] === 'string') to.push(node.config[key])
    }
    if (node && node.keyword === 'render/split' && !modules[id]) {
      for (const key of Object.keys(node.config)) {
        if ((key === 'render_function' || CELL.test(key)) && typeof node.config[key] === 'string')
          to.push(node.config[key])
      }
    }
    return to
  })
  if (flowLoop !== null) fail(nodeOf(flowLoop), 'This flow comes back to a node it already ran: not written as an app.')

  // SVG an app answers as text and a UI in one picture, with no photo under
  // them, is one UI: the markup is read into elements there (helpers `xml`).
  if (!sole) {
    const drawing = nodes.filter((node) => flowNodes[node.id] && draws(node))
    const makers = drawing
      .filter((node) => node.keyword === 'render/image')
      .map((node) => (appInputs[node.id] || []).find((i) => i.field === 'image' && !i.inline))
      .map((input) => (input ? modules[input.source] : undefined))
      .filter((module) => module !== undefined) as GraphModule[]
    const markup =
      drawing.some((node) => node.keyword === 'render/svg' || node.keyword === 'render/gradient') ||
      makers.some((module) => !module.scaled)
    const ui =
      drawing.some((node) => node.keyword === 'render/text' || node.type === 'scene') ||
      makers.some((module) => module.scaled)
    if (markup && ui) use('xml')
  }

  // ---- the three ways in
  const ways: string[] = []
  ways.push(
    `export function get(app, context) {\n  return ${use(painted ? 'renderP' : 'render', 'render')}(app, context, () => {\n    ${(starts.render || []).join('\n    ')}\n  })\n}`
  )
  const moduleNodes = nodes.filter((node) => modules[node.id] && emitted[node.id])
  const initLines: string[] = []
  for (const node of moduleNodes) {
    initLines.push(`${use('init')}(${mod(node.id).name}, ${moduleApp(node, `config_${node.n}`, true)})`)
  }
  for (const line of starts.init || []) initLines.push(line)
  if (initLines.length > 0) {
    ways.push(`export function init(app, context) {\n  G.enter(app, context)\n  ${initLines.join('\n  ')}\n}`)
  }
  const heard: string[] = []
  let hearsAll = false
  const cases: string[] = []
  for (const event of Object.keys(starts)) {
    const flows = starts[event] || []
    if (event === 'render' || event === 'init' || flows.length === 0) continue
    heard.push(event)
    cases.push(`    case ${lit(event)}:\n      ${flows.join('\n      ')}\n      break`)
  }
  const forwards: string[] = []
  for (const node of moduleNodes) {
    const events = mod(node.id).config.events
    if (!Array.isArray(events) || events.length === 0) continue
    const names = events.filter((name: any) => typeof name === 'string')
    if (names.indexOf('*') >= 0) hearsAll = true
    for (const name of names) if (heard.indexOf(name) < 0 && name !== '*') heard.push(name)
    const test = names.indexOf('*') >= 0 ? '' : `if (${lit(names)}.includes(context.event)) `
    forwards.push(
      `${test}kept = G.call(${mod(node.id).name}, 'onEvent', ${moduleApp(node, `config_${node.n}`, true)}, ''${moduleContext(node)}) === true || kept`
    )
  }
  if (cases.length > 0 || forwards.length > 0) {
    use('node')
    const lines = ['export function onEvent(app, context) {', '  G.enter(app, context)', '  let kept = false']
    for (const line of forwards) lines.push('  ' + line)
    if (cases.length > 0) lines.push('  switch (context.event) {', cases.join('\n'), '  }')
    lines.push('  return kept', '}')
    ways.push(lines.join('\n'))
  }

  if (problems.length > 0) return { scene: null, problems, notes: [] }
  const left = nodes.filter((node) => node.type !== 'event' && !emitted[node.id]).length
  if (left > 0)
    notes.push(`${left} node${left === 1 ? '' : 's'} no flow and no input reaches: left out, as they never ran.`)
  if (nodes.some((node) => emitted[node.id] && isObject(node.data.cache) && node.data.cache.enabled === true)) {
    notes.push(
      "A node's cache is kept while the scene's interpreter lives, and never holds a picture the runtime keeps for one render."
    )
  }

  // ---- the files
  let helpers = "// What this scene's graph needed around its nodes (docs/graph-to-app.md).\n"
  if (used.paint || used.image) helpers += `const SCALED = ${scaled ? 'true' : 'false'}\n`
  // Without their comments (they are in this file, and docs/graph-to-app.md
  // says what each does): a device parses the helpers at every scene start.
  for (const name of Object.keys(HELPERS)) {
    if (!used[name]) continue
    helpers += (HELPERS[name] as Helper).code
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n')
  }
  files['graph.ts'] = helpers
  const main = scaled ? 'app.tsx' : 'app.ts'
  files[main] =
    "// Written from this scene's node graph (docs/graph-to-app.md). Each app of\n" +
    '// the graph is a module under apps/, as it was; what the nodes and edges\n' +
    '// said is below, a function for each node.\n' +
    ["import * as G from './graph'"].concat(imports).join('\n') +
    '\n\n' +
    body.join('\n\n') +
    '\n\n' +
    ways.join('\n\n') +
    '\n'

  const permissions: string[] = []
  const settings: string[] = []
  for (const node of moduleNodes) {
    const config = mod(node.id).config
    for (const name of Array.isArray(config.permissions) ? config.permissions : []) {
      if (typeof name === 'string' && permissions.indexOf(name) < 0) permissions.push(name)
    }
    for (const name of Array.isArray(config.settings) ? config.settings : []) {
      if (typeof name === 'string' && settings.indexOf(name) < 0) settings.push(name)
    }
  }
  const config: Record<string, any> = {
    name: String(scene.name || 'Scene'),
    category: 'data',
    description: "Written from the scene's node graph.",
    version: '1.0.0',
    fields: [],
    output: [{ name: 'image', type: 'image' }],
    permissions,
  }
  if (settings.length > 0) config.settings = settings
  if (hearsAll) config.events = ['*']
  else if (heard.length > 0) config.events = heard
  files['config.json'] = JSON.stringify(config, null, 2)

  const written: Record<string, any> = {}
  for (const key of Object.keys(scene)) {
    if (key !== 'nodes' && key !== 'edges' && key !== 'apps' && key !== 'app') written[key] = scene[key]
  }
  written.app = GRAPH_APP_KEY
  written.apps = { [GRAPH_APP_KEY]: { sources: files } }
  return { scene: written, problems, notes }
}
