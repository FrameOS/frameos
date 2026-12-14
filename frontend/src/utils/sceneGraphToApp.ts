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
// decorators. It is the only copy of what a graph means: what an edge is, the
// order inputs are set in and what each built-in node does were the rules of
// the runtime's scene compiler (scene_compiler.nim, "the program" in the
// comments below), which left in FrameOS 2026.12.4, held to this file until
// then by rendering every graph both ways. docs/graph-to-app-fixtures.json
// and docs/graph-to-app-held.json hold it now.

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
// The small built-in apps that were JavaScript in the program too, never a Nim app.
const LOGIC_APPS = ['logic/ifElse', 'logic/setAsState', 'logic/nextSleepDuration', 'logic/breakIfRendering']
const DATA_APPS = ['data/log', 'data/parseJson', 'data/prettyJson']
// The types `typed` in the helpers converts; any other value goes as it is.
const TYPED = ['integer', 'float', 'boolean', 'string', 'text', 'select', 'json', 'color']
// The built-in apps that draw from a flow, each into the room it is in (a scene node does too).
const DRAWING = [
  'render/image',
  'render/split',
  'render/text',
  'render/color',
  'render/gradient',
  'render/svg',
  'render/opacity',
  'render/zoomPan',
]
// The built-in apps whose value is a picture made of what they are given.
const PICTURES = [
  'data/newImage',
  'data/resizeImage',
  'data/rotateImage',
  'data/qr',
  'data/rstpSnapshot',
]
const MAKES: Record<string, string> = {
  'data/newImage': 'newImage',
  'data/resizeImage': 'resize',
  'data/rotateImage': 'rotate',
  'data/qr': 'qr',
  'data/rstpSnapshot': 'snapshot',
}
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
let pass = 0
let placed = 0
let room = null
let keeping = false
let keptNow = 0
let bounds = null
export const enter = (a, c) => {
  app = a
  context = c
  pass++
}
const said = (e) => (e && e.message) || String(e)
// What a node threw and the render goes on without: the error itself, whose
// stack names the node (value_3, flow_7) for the editor's mark on it
// (frameRuntimeErrors.ts). Its words alone to a runtime that writes an error
// as JSON (2026.12.3).
const tell = (e) => api.error(e instanceof Error ? Object.assign(e, { toJSON: () => said(e) }) : said(e))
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
    code: `// The app object a module of the graph is called with: its node's. Its
// state and frame are read where they are asked for, as the scene's own
// are: what the module set with setState it reads back in the same call.
const nodes = {}
export const node = (id, name, category, config) =>
  (nodes[id] = { nodeId: id, nodeName: name, category, config, get state() { return app.state }, get frame() { return app.frame }, log: app.log, logError: app.logError })
export const sameNode = (id, name, category, config) => nodes[id] || node(id, name, category, config)
// One of its functions, when it has it: a module without the one its node
// calls does nothing and says so once, as the runtime says it of an app.
// \`fit\` is how the image node it feeds places its picture: what a fetch in
// it that says no fit gets (frameosFor).
const missing = {}
export const call = (module, name, a, fit, c) => {
  const m = (module && module.default) || module
  if (typeof m[name] != 'function') {
    if (name != 'init' && !missing[a.nodeId + name]) {
      missing[a.nodeId + name] = 1
      api.error('This app has no ' + name + '(), which its node in the scene calls.')
    }
    return undefined
  }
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
  const r = here()
  const w = Math.round(r[2] * s)
  const h = Math.round(r[3] * s)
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
  keep: {
    needs: ['base'],
    code: `// A photo fetched while a node's cache makes its value (cached: \`keeping\`)
// is one the runtime keeps for the app (keep: true), so the renders the
// cache holds draw it with nothing decoded, as the graph's cache held the
// picture its node made: under cover a picture of the room's size, for
// a view that moves over a photo (\`bounds\`: zoomPan) the photo whole at
// the size the view is cut from, under contain and stretch a clear picture
// of the room's size that the photo is decoded into under that fit
// (\`into\`) and the image node draws as it is, at every render, or the
// photo as it was decoded where no decoder scales it into a picture as it
// reads it (a PNG on a host), which the image node places (roomy: what the
// graph's cache held there, made the same way), and under any other
// placement the photo whole, no larger than covers the room, which the
// image node places. \`keptNow\` is that picture, or -1 when
// there was no room to keep one: the photo is fetched as without a cache
// then, and the node does not ask again. A fetch that failed is not made
// twice.
const keepFor = (call, what, o, w, h, more) => {
  const r = call(what, { ...o, ...more, keep: true, width: w, height: h })
  const p = r && (r.image || (r.id ? r : null))
  keptNow = p ? p.id : -1
  return p || (r && r.error && r.error.indexOf('no room') != 0) ? r : undefined
}
const keeps = (o) => keeping && !keptNow && !(o && (o.keep || o.fit || o.box || o.whole || o.colors))
const roomy = (call, what, o, w, h) => {
  const into = api.picture({ width: w, height: h })
  if (!into || into.width != w || into.height != h) return
  const r = call(what, { ...o, fit: fitNow, into })
  // (fetchImage answers { image }, loadAssetImage the picture itself.)
  const p = r && (r.image || (r.id ? r : null))
  if (p) keptNow = api.keepImage(p) ? p.id : -1
  return r
}
const keptAs = (call, what, o, w, h) =>
  fitNow == 'contain' || fitNow == 'stretch'
    ? roomy(call, what, o, w, h)
    : keepFor(call, what, o, w, h, fitNow == 'cover' ? { fit: 'cover' } : { whole: true })
`,
  },
  frameosFor: {
    needs: ['base', 'keep'],
    code: `// \`frameos\` as one module of the graph sees it. A picture it fetches without
// a fit is placed as the image node it feeds says (in the graph the node
// offered its canvas and placement to the app), and what it remembers is its
// own: every app of the graph kept its values apart. Stretch is not said: it
// is what the render of a scene that is one app offers a fetch already, and
// said, a host would hand the module the picture stretched where the graph
// handed it the picture as it came (one it draws inside a UI of its own).
const withFit = (o) =>
  !fitNow || fitNow == 'stretch' || (o && (o.fit || o.keep)) ? o : { ...o, fit: fitNow }
const fetching = (call, what, o) => {
  if (fitNow && keeps(o)) {
    const s = SCALED ? app.frame.scale || 1 : 1
    const r = keptAs(call, what, o, Math.round(context.imageWidth * s), Math.round(context.imageHeight * s))
    if (r !== undefined) return r
  }
  return call(what, withFit(o))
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
  frameosForP: {
    needs: ['paint', 'keep'],
    code: `// \`frameos\` as one module of the graph sees it. A picture it fetches without
// a fit is placed as the image node it feeds says (in the graph the node
// offered its canvas and placement to the app), and what it remembers is its
// own: every app of the graph kept its values apart. Alone in a render,
// stretch is not said: it is what the render of a scene that is one app
// offers a fetch already, and said, a host would hand the module the picture
// stretched where the graph handed it the picture as it came (one it draws
// inside a UI of its own). Beside other pictures the photo goes in the box
// of the canvas that is its node's room, and a box the module says is in it.
// One no image node asked for (a picture to resize, to turn, to draw into)
// is decoded apart, as the graph's node was: the canvas is taken first, or
// the fetch would decode into it (a scene that is one app is offered its
// canvas, and the first fetch with no fit of its own takes the offer).
const fetching = (call, what, o, id) => {
  if (bounds && bounds[2] === id && !(o && (o.keep || o.fit || o.box || o.whole))) {
    // Asked for at a size (a view that moves over it, a resize, a turn): whole, at that size.
    api.canvas()
    const sized = { ...o, whole: true, width: bounds[0], height: bounds[1] }
    const r = keeps(o) ? keepFor(call, what, sized, bounds[0], bounds[1]) : undefined
    return r !== undefined ? r : call(what, sized)
  }
  if (!fitNow || (o && o.keep) || apart) {
    if (!(o && o.keep)) api.canvas()
    return call(what, o)
  }
  if (keeps(o)) {
    const [, , w, h] = here()
    const s = SCALED ? app.frame.scale || 1 : 1
    const r = keptAs(call, what, o, Math.round(w * s), Math.round(h * s))
    if (r !== undefined) return r
  }
  if (lone) return call(what, fitNow == 'stretch' || (o && o.fit) ? o : { ...o, fit: fitNow })
  onto()
  const [x, y, w, h] = here()
  const b = o && o.box
  const r = call(what, { ...o, fit: (o && o.fit) || fitNow, box: b ? [x + b[0], y + b[1], b[2], b[3]] : [x, y, w, h] })
  // (fetchImage answers { image }, loadAssetImage the picture itself.)
  const p = r && (r.image || (r.id ? r : null))
  if (p) placed = p.id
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
    tell(e)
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
    tell(e)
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
    code: `// What a render draws goes into the canvas of the render (frameos.canvas())
// in the order it is drawn, as the graph's nodes drew into theirs. \`room\` is
// where the node now running draws: [x, y, width, height] in the app's
// pixels, null for the whole canvas; a split's cell is a room. A UI an app
// returned as JSX and a <Scene> are not drawn there: they wait in \`ui\`, a
// [room, element] each, and are what the render returns, laid over the canvas
// (a UI keeps its handlers, a scene its own rhythm). One that a later node
// draws over is drawn into the canvas first. \`lone\` is a render's one image
// node making its picture, \`placed\` the photo a fetch put in its room, and
// \`top\` the render's own context, and \`laid\` what makes the waiting ones the
// render's picture (put). \`apart\`: what is drawn now goes into a picture of
// the app's own, not the canvas (pictures).
let top = null
let lone = true
let ui = []
let canvas = null
let laid = null
let apart = false
const isRef = (v) => v != null && v.__frameosType == 'imageRef'
const here = () => room || [0, 0, top.imageWidth, top.imageHeight]
// The size a photo node is asked for its picture at, whole, by the node that
// shows it through the nodes between (the program's planImageBounds): \`a\` is
// [width, height (0: the room's), turned, times, the photo node]: a resize's
// own size, a quarter turn's the other way round, times a view's largest
// zoom. One already asked of that node stands: the outer node's.
const asking = (a) => {
  if (bounds && bounds[2] === a[4]) return bounds
  const s = SCALED ? app.frame.scale || 1 : 1
  const [, , W, H] = here()
  let w = a[0] || Math.round(W * s)
  let h = a[1] || Math.round(H * s)
  if (a[2]) [w, h] = [h, w]
  return a[3] > 1 ? [Math.ceil(w * a[3]), Math.ceil(h * a[3]), a[4]] : [w, h, a[4]]
}
const box = () => ({ box: room || undefined })
const el = (className, children) => ({ type: 'div', props: { className, children } })
const meets = (a, b) => !a || !b || (a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3])
// The canvas, for a node that draws in its room now.
export const onto = () => {
  canvas = canvas || api.canvas()
  if (!canvas) throw new Error('This render has no canvas to draw into')
  ui = ui.filter(([r, v]) => {
    if (!meets(r, room)) return true
    if (v.type == 'Scene')
      throw new Error('A scene with something drawn over it: not written as an app yet (docs/graph-to-app.md)')
    api.draw(canvas, v, { box: r || undefined, autoFit: !apart })
  })
  return canvas
}
`,
  },
  put: {
    needs: ['paint'],
    code: `// A picture an app made, in the room: a UI waits, an <svg> or SVG markup is
// drawn, and so are an error's words (errorPicture: nothing to tap), fitted
// to the panel's colors as the image node fitted the picture it drew. Not in
// a picture that is placed later: that is fitted where it lands.
export const put = (v, sole) => {
  const isUi = typeof v.type == 'string' && v.type != 'svg' && v.props != null
  if (sole || (isUi && !v.words)) return ui.push([room, v])
  const svg = typeof v.svg == 'string' ? v.svg : v
  if (svg == v && v.type != 'svg' && !isUi) throw new Error('A picture of this kind beside others: not written as an app yet (docs/graph-to-app.md)')
  api.draw(onto(), svg, { box: room || undefined, autoFit: !apart })
}
// What waited, as the render's picture: one over the whole canvas is the
// scene's as it is, others a UI of boxes over the canvas.
laid = (all) => (all.length == 1 && !all[0][0] ? all[0][1] : el('relative w-full h-full', all.map(windowed)))
// A waiting picture as an element of the UI the render returns: in its room,
// which it fills unless its own classes size it, as it filled the canvas.
const at = (name, n) => (n < 0 ? '-' : '') + name + '-[' + Math.abs(n) + 'px]'
const windowed = ([r, v]) =>
  el(
    (r ? 'absolute ' + at('left', r[0]) + ' ' + at('top', r[1]) + ' w-[' + r[2] + 'px] h-[' + r[3] + 'px]' : 'absolute inset-0') +
      ' overflow-hidden flex',
    v.type == 'Scene' ? v : { ...v, props: { ...v.props, className: 'w-full h-full ' + (v.props.className || '') } }
  )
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
  if (failed) tell(failed)
  return picture ?? api.canvas()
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
  ui = []
  canvas = null
  failed = null
  rendering++
  try {
    flows()
  } finally {
    rendering--
  }
  if (failed && !canvas && !ui.length) throw failed
  if (failed) tell(failed)
  const all = ui
  ui = []
  // What waited is the render's picture, over the canvas where something was drawn there.
  if (all.length) return laid(all)
  return canvas || api.canvas()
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
const isRef = (v) => v != null && v.__frameosType == 'imageRef'
// A UI an app returned as JSX (not an <svg>, which is drawn as it is), and one as a layer of the canvas's size.
const isUi = (v) => v != null && typeof v.type == 'string' && v.type != 'svg' && v.props != null
const layer = (v) => ({ type: 'div', props: { className: 'absolute inset-0', children: v } })
// A picture the app holds, placed in the canvas as the Render Image app
// places it (frameos.placeImage with a fit: the app's own code).
// Stretched is what the scene does with its app's picture, and one of the
// canvas's size was fitted where it was made: those are the scene's as they are.
const place = (v, fit) => {
  const s = SCALED ? app.frame.scale || 1 : 1
  const W = context.imageWidth
  const H = context.imageHeight
  if (fit == 'stretch' || !W || !H || (v.width / s == W && v.height / s == H)) return null
  return api.placeImage(null, v, { fit })
}
export const image = (fit, make) => {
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
    needs: ['paint', 'put'],
    code: `// Render Image: its picture, placed in the room the node is in as the Render
// Image app places it (frameos.placeImage with a fit: the app's own
// code), under the node's offsets and blend mode (\`o\`) when it has any.
// Alone in a render (\`sole\`) it is the scene's picture as it comes; beside
// others a photo goes into its box of the canvas, an SVG is drawn there and a
// UI waits.
const place = (v, fit, o) =>
  api.placeImage(apart ? canvas : null, v, { fit, ...o, box: room || undefined })
export const image = (fit, make, sole, o, a) => {
  let v
  const was = lone
  const before = bounds
  sole = sole && !apart
  lone = !!sole
  placed = 0
  // (\`a\`: the size a photo node behind a resize, a turn or a view is asked for: helpers \`asking\`.)
  if (a) bounds = asking(a)
  try {
    // Under an offset or a blend mode the picture is made as it is, not
    // decoded into its room: it is placed there by the call below.
    v = make(o ? '' : fit)
    if (v == null) throw new Error('No image provided.')
  } catch (e) {
    // What made the picture failed: the flow goes on without it (render).
    failed = failed || e
    return
  } finally {
    lone = was
    bounds = before
  }
  // Offsets and a blend mode are a picture's: SVG and a UI are drawn into one first.
  if (o && !isRef(v)) v = pictureOf(v)
  if (!isRef(v)) return put(v, sole)
  if (sole) {
    // Stretched is what the scene does with its app's picture; one of the
    // canvas's size was fitted where it was made.
    const [, , W, H] = here()
    const s = SCALED ? app.frame.scale || 1 : 1
    if (o || !(fit == 'stretch' || !W || !H || (v.width / s == W && v.height / s == H))) v = place(v, fit, o) || v
    canvas = v
    return
  }
  // In its box already when the fetch that made it was given one (frameosFor).
  if (v.id !== placed) {
    onto()
    v = place(v, fit, o)
  }
  if (v == null) throw new Error('Render Image: the picture could not be placed')
  canvas = v
}
`,
  },
  pictures: {
    needs: ['paint', 'put'],
    code: `// A picture of the app's own (frameos.picture) for what \`flow\` draws: it is
// the canvas while the flow runs and its whole the room, as a node of the
// graph drew into a picture it was handed or made. A UI drawn there is drawn
// at once (a picture keeps no handlers), and a scene cannot be.
export const into = (p, flow) => {
  if (!isRef(p)) throw new Error('No picture to draw into')
  const s = SCALED ? app.frame.scale || 1 : 1
  const was = [canvas, room, context, ui, apart]
  const w = p.width / s
  const h = p.height / s
  canvas = p
  room = [0, 0, w, h]
  ui = []
  apart = true
  context = { __proto__: context, imageWidth: w, imageHeight: h, targetWidth: w, targetHeight: h, round: false }
  try {
    flow()
    room = null
    onto()
  } finally {
    ;[canvas, room, context, ui, apart] = was
  }
  return p
}
// A clear picture as large as the room the node is in: what a node that draws
// makes when it is asked for its picture and handed none to draw into.
export const blank = () => {
  const s = SCALED ? app.frame.scale || 1 : 1
  const [, , W, H] = here()
  return api.picture({ width: Math.round(W * s), height: Math.round(H * s) })
}
// What a node made, as a picture to hand on: a photo as it is, SVG of a size
// in one of that size, any other SVG and a UI in one as large as the room.
export const pictureOf = (v) => {
  if (v == null) throw new Error('No image provided.')
  if (isRef(v)) return v
  return into(v.width > 0 && v.height > 0 ? api.picture({ width: v.width, height: v.height }) : blank(), () => put(v))
}
`,
  },
  newImage: {
    needs: ['pictures', 'read'],
    code: `// New image: a picture as large as the node says (as its room without), in a
// color at an opacity, and what the node's flow draws there.
export const newImage = (c, flow) => {
  const s = SCALED ? app.frame.scale || 1 : 1
  const [, , W, H] = here()
  const p = api.picture({
    width: read(c.width, 'i', 0) || Math.round(W * s),
    height: read(c.height, 'i', 0) || Math.round(H * s),
    color: read(c.color, 's', '#ffffff'),
    opacity: read(c.opacity, 'f', 1),
  })
  return flow ? into(p, flow) : p
}
`,
  },
  resize: {
    needs: ['pictures', 'read'],
    code: `// Resize image: the picture in one of the size asked for, placed as the node
// says (apps/data/resizeImage: one that fits is centered, not grown, when
// contained), and left as drawn: the frame fits it where it is shown.
export const resize = (c) => {
  const v = pictureOf(c.image)
  const w = read(c.width, 'i', 0)
  const h = read(c.height, 'i', 0)
  let fit = read(c.scalingMode, 's', 'contain')
  if (fit == 'contain' && v.width <= w && v.height <= h) fit = 'center'
  return api.placeImage(api.picture({ width: w, height: h }), v, { fit, blend: 'overwrite', autoFit: false })
}
`,
  },
  qr: {
    needs: ['pictures', 'read', 'errorPicture'],
    code: `// QR Code: the code as a picture (frameos.qrImage: the app's own code), as
// large as the node says: a share of the smaller side of its room, or pixels
// a module or in all, those two larger by the render scale. The frame's own
// address is the runtime's to write: the app names which, and gets a picture.
// Under the node's cache the runtime keeps it for the app (cached).
export const qr = (c) => {
  const s = SCALED ? app.frame.scale || 1 : 1
  const kind = read(c.codeType, 's', 'Frame Control URL')
  const unit = read(c.sizeUnit, 's', 'pixels per dot')
  const [, , W, H] = here()
  const size = read(c.size, 'f', 2)
  const side =
    unit == 'percent' ? (size / 100) * Math.min(Math.round(W * s), Math.round(H * s)) : size * (app.frame.scale || 1)
  const text = read(c.code, 's', '')
  const hold = keeping && !keptNow
  const v = api.qrImage(text, {
    [unit == 'pixels per dot' ? 'module' : 'size']: side,
    padding: read(c.padding, 'i', 1),
    color: read(c.qrCodeColor, 's', '#000000'),
    background: read(c.backgroundColor, 's', '#ffffff'),
    finderRadius: read(c.alRad, 'f', 30),
    moduleRadius: read(c.moRad, 'f', 0),
    moduleGap: read(c.moSep, 'f', 0),
    link: kind == 'Frame Control URL' ? 'control' : kind == 'Frame Image URL' ? 'image' : '',
    keep: hold,
  })
  if (v && hold) keptNow = v.id
  // No picture is a text too long for a code (frameos.qrImage said so in the
  // log): the node's error in words, its length in bytes as the app counted.
  return (
    v ||
    errorPicture(
      'Too much text for a QR code: ' + encodeURIComponent(text).replace(/%../g, '.').length + ' characters'
    )
  )
}
`,
  },
  snapshot: {
    needs: ['pictures', 'read', 'errorPicture', 'keep'],
    code: `// RTSP Snapshot: one frame of a camera's stream at the stream's own size, as
// the node's ffmpeg gave it (videoFrame's \`whole\`), for the image node it
// feeds to place. Under the node's cache the runtime keeps it for the app
// (cached). Written frameos.videoFrame: the planes read a scene's text for
// that call to know the scene needs ffmpeg.
export const snapshot = (c) => {
  const url = read(c.url, 's', '')
  if (!url) return errorPicture('no URL configured')
  const hold = keeping && !keptNow
  const v = frameos.videoFrame(url, {
    whole: true,
    timeout: read(c.timeoutSeconds, 'i', 15),
    keep: hold,
  })
  if (v.image) {
    if (hold) keptNow = v.image.id
    return v.image
  }
  api.error('No picture from the camera: ' + v.error)
  return errorPicture('No picture from the camera.\\n' + v.error)
}
`,
  },
  rotate: {
    needs: ['pictures', 'read'],
    code: `// Rotate image: the picture turned about its middle (frameos.copyImage: the app's own code).
export const rotate = (c) => api.copyImage(pictureOf(c.image), { rotate: read(c.rotationDegree, 'f', 0) })
`,
  },
  zoomPan: {
    needs: ['paint', 'put', 'pictures', 'errorPicture', 'read'],
    code: `// Zoom & Pan: a view that moves over a picture, stretched over the room the
// node is in (frameos.placeImage with a part: nothing decoded, no second
// picture). Where the view is at an instant is the Zoom & Pan app's own
// arithmetic (apps/render/zoomPan), so a scene moves as it did. \`a\`: the size
// its picture is asked for, whole, of the photo node it comes from (helpers
// \`asking\`: the room's times the largest zoom the node states; 0 when a zoom
// is wired or the picture is no photo node's, and it comes as it is).
const turns = {}
const unit = (t) => (t < 0 ? 0 : t > 1 ? 1 : t)
const eased = (t, e) => ((t = unit(t)), e == 'easeInOut' ? t * t * (3 - 2 * t) : e == 'sine' ? (1 - Math.cos(t * Math.PI)) / 2 : t)
const pong = (t) => ((t = unit(t)), t < 0.5 ? t * 2 : 2 - t * 2)
// FNV-1a over each number's eight bytes, the low one first, into [0, 1).
const hash01 = (...values) => {
  let h = 2166136261
  for (const v of values)
    for (let i = 0; i < 8; i++)
      h = Math.imul(h ^ ((i < 4 ? v >>> (8 * i) : Math.floor(v / 4294967296) >>> (8 * (i - 4))) & 255), 16777619) >>> 0
  return (h & 0xffffff) / 0x1000000
}
const anchored = (a, seed) =>
  a == 'top' ? [0.5, 0] : a == 'bottom' ? [0.5, 1] : a == 'left' ? [0, 0.5] : a == 'right' ? [1, 0.5]
    : a == 'random' ? [hash01(seed, 11), hash01(seed, 23)] : [0.5, 0.5]
// Ken Burns: from near one corner towards the one across, picked by the picture's size and the cycle.
const drift = (w, h, seed, t) => {
  const corner = Math.trunc(hash01(w, h, seed, 101) * 4) % 4
  const cx = corner % 2
  const cy = corner < 2 ? 0 : 1
  const jx = (hash01(w, h, seed, 7) - 0.5) * 0.3
  const jy = (hash01(w, h, seed, 13) - 0.5) * 0.3
  const x = unit(1 - cx + jx)
  const y = unit(1 - cy + jy)
  return [x + (unit(cx + jx) - x) * t, y + (unit(cy + jy) - y) * t]
}
export const zoomPan = (id, c, make, a) => {
  const s = SCALED ? app.frame.scale || 1 : 1
  const [, , W, H] = here()
  const cw = Math.round(W * s)
  const ch = Math.round(H * s)
  const wrong = (message) => {
    message = 'Error rendering zoom & pan: ' + message
    api.error(message)
    api.draw(onto(), errorPicture(message), box())
  }
  let v
  const was = bounds
  if (a) bounds = asking(a)
  try {
    v = make('')
  } catch (e) {
    // What made the picture failed: the flow goes on without it (render).
    failed = failed || e
    return
  } finally {
    bounds = was
  }
  if (v == null) return wrong('No image provided.')
  v = pictureOf(v)
  if (!(v.width > 0 && v.height > 0)) return wrong('Invalid crop rect.')
  let d = read(c.durationSeconds, 'f', 60)
  if (!(d > 0)) d = 60
  const now = Date.now() / 1000
  const key = read(c.phaseStateKey, 's', '')
  // Where a scene that keeps its phase in the state left off: read once.
  if (turns[id] === undefined) {
    const p = key ? app.state[key] : undefined
    turns[id] = p === undefined ? 0 : (typeof p == 'number' ? p : 0) * d - now
  }
  const cycles = (now + turns[id]) / d
  const seed = Math.floor(cycles)
  const t = cycles - seed
  const motion = read(c.motion, 's', 'kenBurns')
  const easing = read(c.easing, 's', 'easeInOut')
  const anchor = read(c.anchor, 's', 'center')
  let from = read(c.zoomStart, 'f', 1)
  if (!(from > 0)) from = 1
  let to = read(c.zoomEnd, 'f', 1.4)
  if (!(to > 0)) to = from
  const pans = motion == 'panLeftRight' || motion == 'panTopBottom'
  const zoom = pans ? to : from + (to - from) * eased(motion == 'zoomIn' || motion == 'kenBurns' ? t : pong(t), easing)
  // The largest part of the picture in the room's shape, over the zoom.
  const shape = cw / ch
  let w = v.width
  let h = v.width / shape
  if (h > v.height) {
    h = v.height
    w = v.height * shape
  }
  w /= zoom > 1 ? zoom : 1
  h /= zoom > 1 ? zoom : 1
  const f =
    motion == 'panLeftRight' ? [eased(pong(t), easing), anchored(anchor, seed)[1]]
      : motion == 'panTopBottom' ? [anchored(anchor, seed)[0], eased(pong(t), easing)]
        : motion == 'kenBurns' ? drift(v.width, v.height, seed, eased(t, easing))
          : anchored(anchor, seed)
  onto()
  // (Not fitted to the panel's colors: the app drew its view as it came.)
  const r = api.placeImage(apart ? canvas : null, v, {
    part: [(v.width - w) * unit(f[0]), (v.height - h) * unit(f[1]), w, h],
    box: room || undefined,
    autoFit: false,
  })
  // (Nothing is drawn of a picture that is the canvas itself.)
  if (!r) return
  canvas = r
  if (key) api.setState(key, cycles)
}
`,
  },
  opacity: {
    needs: ['pictures', 'read'],
    code: `// Opacity: from a flow, what is in the room made that much clearer; asked for
// its picture, a copy of the one it is given (a clear one without).
export const fade = (c) => api.fade(onto(), { opacity: read(c.opacity, 'f', 1), box: room || undefined })
export const opacity = (c) => (c.image == null ? blank() : api.copyImage(pictureOf(c.image), { opacity: read(c.opacity, 'f', 1) }))
`,
  },
  split: {
    needs: ['paint', 'read'],
    code: `// A room of the one the node is in, for a flow that draws there: a split's cell.
export const inside = (r, index, flow) => {
  const was = [room, context]
  room = r
  const w = Math.max(1, Math.round(r[2]))
  const h = Math.max(1, Math.round(r[3]))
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
// Split: a grid of cells (frameos.splitBox: the Split app's), each a room of the
// one the node is in and the flow that draws there.
export const split = (c, cells, other) => {
  const rows = read(c.rows, 'i', 1)
  const columns = read(c.columns, 'i', 1)
  if (rows <= 0 || columns <= 0) throw new Error('Grid: Invalid ' + (rows <= 0 ? 'rows' : 'columns') + ' value')
  const boxes = api.splitBox({ rows, columns, gap: c.gap, margin: c.margin, widthRatios: c.width_ratios, heightRatios: c.height_ratios, ...box() })
  if (!boxes) throw new Error('Grid: its cells could not be worked out')
  boxes.forEach((r, i) => {
    const flow = cells[Math.floor(i / columns) + ',' + (i % columns)] || other
    if (flow) inside(r, i, flow)
  })
}
`,
  },
  fill: {
    needs: ['paint', 'read'],
    code: `// Render Color: its room filled.
export const fill = (c) => api.clear(onto(), { color: read(c.color, 's', '#ffffff'), box: room || undefined })
`,
  },
  gradient: {
    needs: ['paint', 'read'],
    code: `// Render Gradient: its room filled from one color to the other along an
// angle (apps/render/gradient: the line through the middle, as long as the diagonal).
export const gradient = (c) => {
  const [, , w, h] = here()
  const rad = (read(c.angle, 'f', 45) * Math.PI) / 180
  const dx = (Math.cos(rad) * Math.sqrt(w * w + h * h)) / 2
  const dy = (Math.sin(rad) * Math.sqrt(w * w + h * h)) / 2
  api.draw(
    onto(),
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '"><defs>' +
      '<linearGradient id="a" gradientUnits="userSpaceOnUse" x1="' + (w / 2 - dx) + '" y1="' + (h / 2 - dy) + '" x2="' + (w / 2 + dx) + '" y2="' + (h / 2 + dy) + '">' +
      '<stop offset="0" stop-color="' + read(c.startColor, 's', '#800080') + '"/><stop offset="1" stop-color="' + read(c.endColor, 's', '#ffc0cb') + '"/>' +
      '</linearGradient></defs><rect width="' + w + '" height="' + h + '" fill="url(#a)"/></svg>',
    box()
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
  api.draw(onto(), text, box())
}
`,
  },
  text: {
    needs: ['paint', 'read'],
    code: `// Render Text: the node's text in its room, drawn by the Text app's own code
// (frameos.text). No text draws nothing, and takes no canvas for it.
const words = (c) => ({
  text: read(c.text, 's', ''),
  richText: read(c.richText, 's', 'disabled'),
  position: read(c.position, 's', 'center'),
  vAlign: read(c.vAlign, 's', 'middle'),
  offsetX: read(c.offsetX, 'f', 0),
  offsetY: read(c.offsetY, 'f', 0),
  padding: read(c.padding, 'f', 10),
  font: read(c.font, 's', ''),
  fontColor: read(c.fontColor, 's', '#ffffff'),
  fontSize: read(c.fontSize, 'f', 32),
  borderColor: read(c.borderColor, 's', '#000000'),
  borderWidth: read(c.borderWidth, 'i', 2),
  overflow: read(c.overflow, 's', 'fit-bounds'),
})
export const text = (c) => read(c.text, 's', '') !== '' && api.text(onto(), { ...words(c), ...box() })
`,
  },
  textPicture: {
    needs: ['text'],
    code: `// Render Text asked for its picture: the text alone in one cropped to its
// letters, set as it would be in the room (frameos.text with no canvas).
export const textPicture = (c) => api.text({ ...words(c), box: [0, 0, here()[2], here()[3]] })
`,
  },
  errorPicture: {
    needs: ['paint', 'put'],
    code: `// An error as the picture a built-in app answered with (utils/image.nim
// writeError): its words in the middle of a white room, sized by the room.
export const errorPicture = (message) => {
  const [, , W, H] = here()
  const s = SCALED ? app.frame.scale || 1 : 1
  const m = Math.min(W, H) * s
  return {
    ...el(
      'w-full h-full bg-white text-black text-center flex flex-col justify-center leading-[1.149] p-[' +
        +(Math.max(16, m / 20) / s).toFixed(2) + 'px] text-[' + +(Math.max(16, Math.min(44, m / 24)) / s).toFixed(2) + 'px]',
      message.split('\\n').map((line) => el('', line || '\\u00a0'))
    ),
    words: true,
  }
}
// Render Image with no picture wired: its error in words where the picture
// would be, as the app drew it, and in the log. Not fitted: the node drew
// its own error, where a picture that is another node's error was placed
// and fitted like any (put).
export const noImage = () => {
  api.error('Error rendering image: No image provided.')
  api.draw(onto(), errorPicture('Error rendering image: No image provided.'), box())
}
`,
  },
  download: {
    needs: ['frameosForP', 'read', 'errorPicture'],
    code: `// Download Image: the picture at a URL, placed as the image node it feeds says.
export const download = (id, fit, c) => {
  const was = fitNow
  fitNow = fit || ''
  try {
    const r = fetching(api.fetchImage, read(c.url, 's', ''), undefined, id)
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
  localImage: {
    needs: ['frameosForP', 'read', 'errorPicture'],
    code: `// Local Image: the pictures of a folder of the frame, one each time it is
// asked, by name or at random (every picture once a round), the node's
// counter and the photo's metadata in the scene's state. The folder is listed
// and the photo decoded by the calls the app was: frameos.listAssets (the same
// walk past hidden and junk files) and loadAssetImage (the photo's color
// profile, straight into its room under the image node's placement). What
// the node kept between renders is remembered, so it outlives the
// interpreter. \`again\`: the node's cache still wants the picture it had
// (cached), so the photo shown is loaded again and nothing steps on; a
// scene drawn again before it is due (context.repainting) shows it too.
const KINDS = '.jpg.jpeg.png.gif.bmp.webp.svg.'
const INTO =
  ' cover contain stretch center top-left top-center top-right center-left center-right bottom-left bottom-center bottom-right '
// Random order goes in rounds. A round has a seed, the seed gives every name
// a key, and the round shows the pictures by rising key: where it is is one
// number, the seed and the key shown last, which the node's state key keeps
// through a restart and a deep sleep (the node's own numbers, so a frame goes
// on in the round it was in). The picture after \`place\`, how many of its
// round came before it, and the place to keep; past the last one, and for a
// place that is none, a new round, and not with the picture just shown.
const KEYS = 0x100000000
const SEEDS = 0x200000 // 53 bits with the key: what a number holds exactly
const mixed = (v) => {
  v = Math.imul(v ^ (v >>> 16), 0x85ebca6b)
  v = Math.imul(v ^ (v >>> 13), 0xc2b2ae35)
  return (v ^ (v >>> 16)) >>> 0
}
const drawn = (names, place) => {
  let seed = place > 0 && place < KEYS * SEEDS ? Math.floor(place / KEYS) : 0
  let last = seed ? place % KEYS : 0
  let shown = -1
  let next = { at: 0, before: 0, place: 0 }
  for (let tries = 0; tries < 17; tries++) {
    if (seed) {
      let at = -1
      let before = 0
      let lowest = KEYS
      const start = mixed(seed)
      for (let i = 0; i < names.length; i++) {
        const name = names[i]
        let key = start
        for (let j = 0; j < name.length; j++) key = Math.imul(key ^ name.charCodeAt(j), 16777619)
        key = mixed(key) || 1
        if (key <= last) {
          before++
          if (key == last) shown = i
        } else if (key < lowest) {
          at = i
          lowest = key
        }
      }
      if (at >= 0) {
        next = { at, before, place: seed * KEYS + lowest }
        if (last || at != shown || names.length == 1) return next
      }
    }
    seed = 1 + Math.floor(Math.random() * (SEEDS - 1))
    last = 0
  }
  return next
}
export const localImage = (id, fit, c, again) => {
  const path = read(c.path, 's', '')
  const search = read(c.search, 's', '')
  const random = read(c.order, 's', 'random') == 'random'
  const counterKey = read(c.counterStateKey, 's', '')
  const metaKey = read(c.metadataStateKey, 's', '')
  // What the runtime decodes: an ESP32 has neither QOI nor PPM.
  const kinds = app.frame.embedded ? KINDS : KINDS + 'qoi.ppm.'
  const isPicture = (f) => {
    const d = f.lastIndexOf('.')
    return d > 0 && kinds.indexOf(f.slice(d).toLowerCase() + '.') >= 0
  }
  // The folder as the asset calls take it: from the frame's assets folder
  // when it is in there, which every frame reads; any other is a whole path
  // in the storage "files", the rest of a Raspberry Pi.
  const root = String(app.frame.assetsPath || '/srv/assets').replace(/\\/+$/, '')
  const given = path.replace(/\\/+$/, '') || root
  const folder = given == root ? '' : given.startsWith(root + '/') ? given.slice(root.length + 1) : given
  const where = folder[0] == '/' ? { storage: 'files' } : {}
  const from = folder ? folder.length + 1 : 0
  const whole = (file) => (file[0] == '/' ? file : root + '/' + file)
  const wrong = (message) => {
    api.error(message)
    return errorPicture(message)
  }
  const none = () =>
    wrong(
      (search ? 'No images matching the search query "' + search + '" found' : 'No images found') +
        ' in the folder: ' +
        path
    )
  let files = api.listAssets(folder, where)
  // One picture, named: whatever it is called and whatever the search.
  if (!files.length && isPicture(folder)) files = [folder]
  else {
    const query = search.toLowerCase()
    files = files.filter((f) => isPicture(f) && (!query || f.slice(from).toLowerCase().includes(query)))
  }
  const n = files.length
  if (!n) return none()
  // Where the node is. By name: after the picture it showed last while that is
  // still there, else at its counter. At random: after its place in the round.
  // Both start at the state key when the node has one; a new folder or search
  // reads the counter again, and starts a new round.
  const key = '/local/' + id
  let m = api.recall(key)
  if (!m || m.path !== path || m.search !== search)
    m = { path, search, counter: counterKey && !(m && random) ? Math.trunc(+app.state[counterKey]) || 0 : 0 }
  if (!random)
    // By name whatever its case, as a file browser lists them.
    files = files
      .map((f) => [f.toLowerCase(), f])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
      .map((p) => p[1])
  const last = m.file == null ? -1 : files.indexOf(m.file)
  const same = (again || context.repainting) && last >= 0
  // A file with nothing in it is no picture: the next one.
  const empty = (at) => !(api.assetSize(files[at], where) > 0)
  let at = last
  let index = last
  let tries = 0
  if (!same) {
    if (random) {
      const names = files.map((f) => f.slice(from))
      do {
        if (tries++ >= 2 * n) return none()
        const next = drawn(names, m.counter)
        at = next.at
        index = next.before
        m.counter = next.place
      } while (empty(at))
    } else {
      // A place in a round of random order is no counter.
      const counter = m.counter < KEYS / 2 ? m.counter | 0 : 0
      at = last >= 0 ? (last + 1) % n : ((counter % n) + n) % n
      while (empty(at)) {
        if (++tries >= n) return none()
        at = (at + 1) % n
      }
      index = at
      m.counter = (at + 1) % n
    }
    if (counterKey) api.setState(counterKey, m.counter)
    api.log('Loading image: ' + whole(files[at]))
  }
  const file = files[at]
  // It moves on before the picture is read: one that cannot be read does not stall the node.
  m.file = file
  api.remember(key, m)
  const was = fitNow
  const keepsNow = keeping
  fitNow = INTO.indexOf(' ' + fit + ' ') >= 0 ? fit : ''
  // A photo with a color profile of its own is not kept for the node's
  // cache: the runtime sets no render's palette for a picture an app keeps.
  if (keeping && api.assetSize(file + '.frameos.json', where) > 0) keeping = false
  let v
  try {
    v = fetching(api.loadAssetImage, file, metaKey ? { ...where, exif: true } : where, id)
  } finally {
    fitNow = was
    keeping = keepsNow
  }
  if (!v) return wrong('An error occurred while loading the image: ' + whole(file))
  if (metaKey && !same) {
    // Its size as the node had it: the room's, for a picture decoded into it.
    const s = SCALED ? app.frame.scale || 1 : 1
    const [, , W, H] = here()
    const inRoom = v.id === placed
    const meta = {
      path: whole(file),
      filename: file.slice(from),
      index,
      total: n,
      width: inRoom ? Math.round(W * s) : v.width,
      height: inRoom ? Math.round(H * s) : v.height,
    }
    if (v.exif) meta.exif = v.exif
    if (v.exifSummary) meta.exifSummary = v.exifSummary
    api.setState(metaKey, meta)
  }
  return v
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
  webStream: {
    needs: ['base', 'read'],
    code: `// Download URL into a field that reads its bytes as they come (byteIter):
// the body as a stream (frameos.fetchStream), never a string of the app's.
// The node's last one is closed when it downloads again, and read from its
// start by each app it is handed to. What could not be had is no bytes.
const streams = {}
export const webStream = (id, c) => {
  if (streams[id]) api.streamClose(streams[id])
  return (streams[id] = api.fetchStream(read(c.url, 's', '')) || api.createStream(''))
}
export const again = (ref) => {
  api.streamRewind(ref)
  return ref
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
    tell(e)
  }
}
`,
  },
  sceneState: {
    needs: [],
    code: `// A dispatch node's setSceneState: its keys are the state, each in its
// field's kind (i an integer, f a number, b a boolean, s a text), under
// "state" as the event takes it; "render" is the one key that is not state.
export const sceneState = (p, kinds) => {
  const state = {}
  const root = {}
  const yes = (v) => (typeof v == 'string' ? /^(true|1|yes|y)$/i.test(v) : v === true)
  const num = (v) => (typeof v == 'number' || typeof v == 'string' ? +v || 0 : 0)
  for (const k in p) {
    const v = p[k]
    const t = kinds[k]
    if (t == 'i') state[k] = Math.trunc(num(v))
    else if (t == 'f') state[k] = num(v)
    else if (t == 'b') state[k] = yes(v)
    else if (t == 's') state[k] = typeof v == 'string' ? v : JSON.stringify(v)
    else if (k == 'render') root.render = yes(v)
    else state[k] = v
  }
  if (Object.keys(state).length > 0) root.state = state
  return root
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
    tell(e)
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
// the interpreter. A picture is kept for the renders the cache is, as the
// graph's cache held the picture its node made: a photo the runtime kept
// for the app as it was fetched (keep), and any other picture the node made
// (one a module drew, a resize's, a fetch decoded apart) kept as it is
// (frameos.keepImage: nothing is copied). It is the picture of whoever took
// it (\`own\`): a room of a size under cover, and one for every other taker,
// the one its first asked for, as the graph's cache kept one. It is good
// while it is still there: the runtime lets the oldest go when an app keeps
// many, and keeps none a device has no room for. Such a picture is good for
// the render it was made in (\`pass\`): one picture for every node that takes
// it, and made again at the next. One a fetch put straight into its node's
// room of the canvas (\`placed\`) is no picture to hand on or to keep. A kept
// picture goes before the next is made. A cache that is
// still good while its picture is not held has the node make the same value
// again (\`again\`: Local Image then loads the photo it showed and does not
// step on), and keeps the time the first was made: the program's
// remakingCachedValue. A node whose kept photo was not its value (a module
// that draws it in a UI of its own) is not asked to keep one again.
const kept = {}
// The key of a node's inputs: as JSON, and a picture among them by its size
// alone (the graph's cache keyed an image so: another picture of the same
// size is no new input).
export const keyOf = (inputs) =>
  JSON.stringify(inputs, (name, v) => (v != null && v.__frameosType == 'imageRef' ? [v.width, v.height] : v))
export const cached = (id, seconds, expr, key, make, fit) => {
  let k = kept[id]
  const now = Date.now()
  const good =
    k &&
    (expr === undefined || k.expr === expr) &&
    (key === undefined || k.key === key) &&
    (seconds == null || now <= k.at + seconds * 1000)
  // Who takes it: under cover a room of a size (rooms of one size share
  // their picture), and any other taker the picture as it is, which its
  // image node places (the graph kept the one its first such node asked
  // for: contained in a room, a picture of that room's size).
  const taker = fit != 'cover' || (bounds && bounds[2] === id) ? 'whole' : fit + '/' + (room ? room[2] + 'x' + room[3] : '')
  if (k) {
    // (A kept photo that was not the node's value was drawn in the render it was made in.)
    if (k.loose && k.loose[0] != pass) {
      api.releaseImage({ id: k.loose[1] })
      k.loose = 0
    }
    if (!good) for (const t in k.own) api.releaseImage(k.own[t])
    else if (k.own[taker] && api.hasImage(k.own[taker])) return k.own[taker]
    if (good && (k.pass ? k.pass == pass : !k.held)) return k.value
  }
  const again = !!good
  if (!again) k = kept[id] = { at: now, expr, key, own: {}, loose: 0, plain: !!k && k.plain }
  const was = keeping
  const before = keptNow
  keeping = !k.plain
  keptNow = 0
  let value
  let mine
  let made = false
  try {
    value = make(again)
    made = true
  } finally {
    mine = keptNow
    keeping = was
    keptNow = before
    // A node that threw is asked again at the next render, as the graph
    // asked it: nothing of it is kept, and what it kept before goes.
    if (!made) {
      for (const t in k.own) api.releaseImage(k.own[t])
      if (mine > 0) api.releaseImage({ id: mine })
      delete kept[id]
    }
  }
  const ref = value != null && value.__frameosType == 'imageRef'
  k.held = ref && value.id === mine
  if (!k.held && mine) {
    k.plain = true
    if (mine > 0) k.loose = [pass, mine]
  }
  // A picture of this render that is the node's value: kept as it is
  // (not one there was no room to keep a moment ago).
  if (!k.held && mine != -1 && ref && value.id !== placed && api.keepImage(value)) k.held = true
  if (k.held) k.own[taker] = value
  k.value = value
  k.pass = ref && !k.held ? (value.id === placed ? -1 : pass) : 0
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

/**
 * A code node's JavaScript as it is kept. The editor has saved some with a
 * comma or a semicolon after them, which is no expression once it is a
 * function's body: those go, as the runtime that ran graphs took them off.
 */
function codeSnippet(data: any): string {
  if (typeof data.codeJS === 'string') return data.codeJS.replace(/[\s,;]+$/, '').replace(/^\s+/, '')
  if (typeof data.code === 'string') return data.code
  return ''
}

/** A name as a JavaScript identifier (the scene compiler's `toJsIdent`). */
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

/** A file of code without its comments: what it does, not what it says of itself. */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\x60\\])\/\/.*$/gm, '$1')
}

/**
 * The key of the app when the graph is exactly the three nodes a scene that
 * is one app stands for (utils/sceneApp.ts `sceneAppNodes` /
 * `sceneAppEdges`, scene_app.nim; test_scene_app.nim holds the two to the
 * same pixels), else ''. The converter's alone: no runtime and no plane takes
 * a graph for one app by its shape (docs/graph-to-app.md "A graph that is one
 * app"). Exactly is by what the graph does, as this file reads it: the ids,
 * the places, an edge's type are the editor's; a node's data is its keyword
 * and its config and nothing else (a name is not); the app's config is
 * empty; the image node stretches and blends as it does unsaid (`normal`).
 */
function standsForOneApp(rawNodes: any[], rawEdges: any[]): string {
  if (rawNodes.length !== 3 || rawEdges.length !== 2) return ''
  const only = (data: any, keys: string[]): boolean => Object.keys(data).every((key) => keys.indexOf(key) >= 0)
  const empty = (value: any): boolean => value === undefined || (isObject(value) && Object.keys(value).length === 0)
  let event: any = null
  let app: any = null
  let image: any = null
  for (const node of rawNodes) {
    if (!isObject(node) || !isObject(node.data) || typeof node.id !== 'string') return ''
    const data = node.data
    if (node.type === 'event' && data.keyword === 'render' && only(data, ['keyword']) && !event) event = node
    else if (node.type === 'app' && data.keyword === 'render/image' && !image) {
      const config = data.config
      if (!only(data, ['keyword', 'config']) || !isObject(config) || !only(config, ['placement', 'blendMode'])) return ''
      if (config.placement !== 'stretch' || ['', 'normal', undefined].indexOf(config.blendMode) < 0) return ''
      image = node
    } else if (node.type === 'app' && typeof data.keyword === 'string' && /^[^/]+$/.test(data.keyword) && !app) {
      if (!only(data, ['keyword', 'config']) || !empty(data.config)) return ''
      app = node
    } else return ''
  }
  if (!event || !app || !image || event.id === app.id || app.id === image.id || event.id === image.id) return ''
  const edge = (source: string, sourceHandle: string, targetHandle: string): boolean =>
    rawEdges.some(
      (e) =>
        isObject(e) &&
        e.source === source &&
        e.target === image.id &&
        e.sourceHandle === sourceHandle &&
        e.targetHandle === targetHandle
    )
  return edge(event.id, 'next', 'prev') && edge(app.id, 'fieldOutput', 'fieldInput/image') ? app.data.keyword : ''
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

  // A graph that is exactly what a scene that is one app stands for is
  // written as that scene: the app as it is, no helpers and no glue.
  const single = standsForOneApp(rawNodes, rawEdges)
  if (single && isOwn(single) && MAIN_FILES.some((name) => typeof ownApps[single].sources[name] === 'string')) {
    const written: Record<string, any> = {}
    for (const key of Object.keys(scene)) {
      if (key !== 'nodes' && key !== 'edges' && key !== 'apps' && key !== 'app') written[key] = scene[key]
    }
    written.app = single
    written.apps = { [single]: ownApps[single] }
    notes.push('The graph is the three nodes a scene that is one app stands for: written as that app (docs/scene-apps.md).')
    return { scene: written, problems, notes }
  }

  // The nodes and the edges, read as the scene compiler's `sceneGraph` read them.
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

  /** Whether a node's value is wired into another node. */
  const handedOn = (id: string): boolean =>
    [appInputs, codeInputs].some((table) =>
      Object.keys(table).some((target) => (table[target] || []).some((i) => !i.inline && i.source === id))
    )
  /** A field as the scene states it: its text, the app's own (`otherwise`) when the node says nothing; null when wired. */
  const stated = (node: GraphNode, field: string, otherwise: string): string | null =>
    (appInputs[node.id] || []).some((i) => i.field === field)
      ? null
      : node.config[field] === undefined || node.config[field] === null
        ? otherwise
        : String(node.config[field])
  /** The largest zoom a Zoom & Pan node states, at least 1 (the app's own where it states none); 0 when one is wired or no number. */
  const zoomOf = (node: GraphNode): number => {
    let k = 1
    for (const key of ['zoomStart', 'zoomEnd']) {
      const value = stated(node, key, key === 'zoomStart' ? '1.0' : '1.4')
      if (value === null || (value !== '' && isNaN(Number(value)))) return 0
      if (value !== '' && Number(value) > k) k = Number(value)
    }
    return k
  }
  /**
   * The size a photo node is asked for its picture at, whole, by the image node or the view (`times`: its
   * largest zoom, 0 when not known) the picture is for, as the program asked (its planner's planImageBounds):
   * through the nodes between that hand a size on (a resize: its own; a quarter turn: the other way round; a
   * view: times its zoom) to a Local Image or a Download Image node. `'0'`: no size, the photo as it comes.
   * That is when the chain ends anywhere else (a module sizes its own picture), when a size on the way is not
   * the scene's as written (a wired field, any other angle), and when the photo is wired straight into an
   * image node (`direct` false), which places it itself.
   */
  const QUARTER = ['90', '90.0', '270', '270.0', '-90', '-90.0', '-270', '-270.0', '450', '450.0']
  const STRAIGHT = ['0', '0.0', '180', '180.0', '-180', '-180.0', '360', '360.0', '540', '540.0']
  const asks = (consumer: GraphNode, times: number, direct: boolean): string => {
    if (!times) return '0'
    let size = [0, 0]
    let turned = false
    let at = consumer
    for (let hop = 0; hop < 9; hop++) {
      const input = (appInputs[at.id] || []).filter((i) => i.field === 'image').pop()
      if (!input || input.inline || !byId[input.source]) return '0'
      const next = nodeOf(input.source)
      if (next.type !== 'app' || modules[next.id]) return '0'
      if (next.keyword === 'data/localImage' || next.keyword === 'data/downloadImage')
        return hop > 0 || direct ? `[${size[0]}, ${size[1]}, ${turned ? 1 : 0}, ${times}, ${next.n}]` : '0'
      if (next.keyword === 'data/resizeImage') {
        const w = stated(next, 'width', '')
        const h = stated(next, 'height', '')
        if (!w || !h || !(Math.trunc(Number(w)) > 0 && Math.trunc(Number(h)) > 0)) return '0'
        size = [Math.trunc(Number(w)), Math.trunc(Number(h))]
        turned = false
        times = 1
      } else if (next.keyword === 'data/rotateImage') {
        const by = stated(next, 'rotationDegree', '0') || ''
        if (QUARTER.indexOf(by) >= 0) turned = !turned
        else if (STRAIGHT.indexOf(by) < 0) return '0'
      } else if (next.keyword === 'render/zoomPan') {
        const k = zoomOf(next)
        if (!k) return '0'
        times *= k
      } else return '0'
      at = next
    }
    return '0'
  }
  /** What an image node places its picture under beside a placement: an offset, a blend mode, set or wired. */
  const placedUnder = (node: GraphNode): boolean =>
    ['offsetX', 'offsetY'].some((key) => node.config[key] !== undefined && Number(node.config[key]) !== 0) ||
    (typeof node.config.blendMode === 'string' && ['', 'normal'].indexOf(node.config.blendMode) < 0) ||
    (appInputs[node.id] || []).some((i) => ['offsetX', 'offsetY', 'blendMode'].indexOf(i.field) >= 0)
  /**
   * Whether the scene draws more than one picture of an app's own: a split, a
   * built-in app that draws, a scene, a download, a second image node, a
   * picture made to be handed on, an image node with an offset or a blend
   * mode. Its helpers are the painter's (a room each, what was drawn kept in
   * order); any other scene gets the few lines that return its one picture,
   * and no text to parse at every start for what it never draws.
   */
  const painted =
    nodes.filter((node) => node.type === 'app' && node.keyword === 'render/image').length > 1 ||
    nodes.some(
      (node) =>
        node.type === 'scene' ||
        (node.type === 'app' &&
          (node.keyword === 'data/downloadImage' ||
            node.keyword === 'data/localImage' ||
            PICTURES.indexOf(node.keyword) >= 0 ||
            (node.keyword === 'render/image' && (placedUnder(node) || handedOn(node.id))) ||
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
  /** The module every node of an app runs, by its keyword, where they can share one. */
  const shared: Record<string, GraphModule> = {}
  /** The module of a node that has one. */
  const mod = (id: string): GraphModule => modules[id] as GraphModule
  for (const node of nodes) {
    if (node.type !== 'app' || !isOwn(node.keyword)) continue
    if (shared[node.keyword]) {
      // Written once, however many nodes run it: each calls it with an app
      // object of its own (its config, its name), and nothing else of it is a
      // node's.
      modules[node.id] = shared[node.keyword] as GraphModule
      continue
    }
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
    // One module for all the nodes that run the app, unless a node needs one
    // of its own, as each node of the graph had: a `frameos` that is its
    // node's (above), or a value the module's top level keeps (a `let` or a
    // `var` there: a count, the last answer), which each node kept apart.
    if (!own && !texts.some((file) => /^(export\s+)?(let|var)\s/m.test(withoutComments(sources[file])))) {
      shared[node.keyword] = modules[node.id] as GraphModule
    }
    for (const file of Object.keys(sources)) {
      let text = sources[file]
      if (file === 'config.json' || typeof text !== 'string') continue
      if (own && CODE_FILE.test(file) && /\bframeos\b/.test(text)) {
        // Its code, not what it says of itself: a comment's "as frameos.measure is" declares nothing, and
        // neither does a type's `declare const frameos`.
        const code = withoutComments(text).replace(/\bdeclare\s+(const|let|var|function|class)\s+frameos\b/g, '')
        if (
          /\b(const|let|var|function|class)\s+frameos\b|\bas\s+frameos\s*(,|\}|from\b)|\{[^}]*\bframeos\b[^}]*\}\s*from\b/.test(
            code
          )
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
  // An app.tsx when a module of the graph is one: its UI is laid out at the render scale.
  const scaled = Object.keys(modules).some((id) => mod(id).scaled)

  // ---- what each node is, as code
  let body: string[] = []
  const valueNodes: Record<string, boolean> = {}
  const flowNodes: Record<string, boolean> = {}
  const label = (node: GraphNode): string => {
    const name = typeof node.data.name === 'string' && node.data.name ? `"${node.data.name}" ` : ''
    const what = node.type === 'app' ? node.keyword : node.type + (node.keyword ? ' ' + node.keyword : '')
    // (Every character that ends a line of JavaScript, or the name's rest would be code.)
    return `// ${name}(${what})`.replace(/[\n\r\u2028\u2029]/g, ' ')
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
  const valueOf = (
    node: GraphNode,
    params: string,
    inputs: string,
    make: (inputs: string, again: string) => string
  ): string => {
    const cache = isObject(node.data.cache) ? node.data.cache : {}
    if (cache.enabled !== true) return `const value_${node.n} = (${params}) => ${make(inputs, '')}`
    // (\`again\`: the helpers' cached tells a make that takes it.)
    const made = (given: string): string => {
      const body = make(given, 'again')
      return `(${body === make(given, '') ? '' : 'again'}) => ${body}`
    }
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
        `  return ${use('cached')}(${node.n}, ${seconds}, ${expr}, G.keyOf(inputs), ${made('inputs')}${params ? `, ${params}` : ''})\n}`
      )
    }
    return `const value_${node.n} = (${params}) => ${use('cached')}(${node.n}, ${seconds}, ${expr}, undefined, ${made(inputs)}${params ? `, ${params}` : ''})`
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
  /** A node's inputs but the picture it would draw into: `inputImage` is read only when the node is asked for its picture. */
  const drawnInputs = (node: GraphNode, without = 'inputImage'): GraphInput[] =>
    (appInputs[node.id] || []).filter((i) => i.field !== without)
  /**
   * `const value_<n> = …` for a node that draws, asked for its picture: what
   * `draw` draws, in the picture wired into its `inputImage`, or in a clear
   * one as large as the room it is asked in (as the app's get() made one).
   */
  const drawnValue = (node: GraphNode, draw: string): string => {
    const target = (appInputs[node.id] || []).filter((i) => i.field === 'inputImage' && (i.inline || byId[i.source]))[0]
    const picture = target ? producer(target) : `${use('pictures', 'blank')}()`
    return valueOf(node, '', '', () => `${use('pictures', 'into')}(${picture}, () => ${draw})`)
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
      let payload = over(lit(node.config), inputs)
      if (node.keyword === 'setSceneState') {
        // What the node sets is the scene's state, each key in its field's
        // kind; the event takes it under `state`.
        const kinds: Record<string, string> = {}
        for (const key of Object.keys(node.config).concat(ordered(appInputs[node.id]).map((input) => input.field))) {
          const type = fieldTypes[key]
          if (type === undefined || type === 'json') continue
          kinds[key] = type === 'integer' ? 'i' : type === 'float' ? 'f' : type === 'boolean' ? 'b' : 's'
        }
        payload = `${use('sceneState')}(${payload}, ${lit(kinds)})`
      }
      const send = stepped(`frameos.dispatch(${lit(node.keyword)}, ${payload})`, inputs)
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
      let picture = '() => null'
      let fit = lit(
        typeof node.config.placement === 'string' && node.config.placement ? node.config.placement : 'cover'
      )
      // What it is placed under: the offsets and the blend mode the node set or has wired.
      const under: Record<string, string> = {}
      for (const key of ['offsetX', 'offsetY']) {
        const n = Number(node.config[key])
        if (node.config[key] !== undefined && n !== 0 && !isNaN(n)) under[key] = String(n)
      }
      if (typeof node.config.blendMode === 'string' && ['', 'normal'].indexOf(node.config.blendMode) < 0)
        under.blend = lit(node.config.blendMode)
      let wired = false
      for (const input of ordered(appInputs[node.id])) {
        if (input.field === 'image' && input.inline) picture = `() => ${producer(input)}`
        else if (input.field === 'image') {
          // The node that makes the picture is told the placement (helpers `call`).
          valueNodes[input.source] = true
          picture = `value_${nodeOf(input.source).n}`
        } else if (input.field === 'inputImage') continue
        else if (['placement', 'offsetX', 'offsetY', 'blendMode'].indexOf(input.field) >= 0) {
          wired = true
          if (input.field === 'placement') fit = `${use('typed')}('string', ${producer(input)})`
          else if (input.field === 'blendMode') under.blend = `${use('typed')}('string', ${producer(input)})`
          else under[input.field] = `${use('typed')}('integer', ${producer(input)})`
        } else fail(node, `Render Image with its "${input.field}" wired: not written as an app yet.`)
      }
      const keys = Object.keys(under)
      const o = keys.length > 0 ? `{ ${keys.map((key) => `${key}: ${under[key]}`).join(', ')} }` : ''
      // SVG and a UI under an offset or a blend mode are drawn into a picture first (helpers `pictureOf`).
      if (o) use('pictures')
      // The size a photo node behind a resize, a turn or a view is asked for (`asks`).
      const a = painted && node.config.inputImage == null ? asks(node, 1, false) : '0'
      const place = (alone: boolean): string =>
        !painted
          ? `${use('image')}(${fit}, ${picture})`
          : picture === '() => null'
            ? `${use('errorPicture', 'noImage')}()`
            : `${use('imageP', 'image')}(${fit}, ${picture}${
                a !== '0' ? `, ${alone}, ${o || 'undefined'}, ${a}` : o ? `, ${alone}, ${o}` : alone ? ', true' : ''
              })`
      // Asked for its picture: placed in the one wired into `inputImage`, or in a clear one (drawnValue).
      if (isValue) lines.push(drawnValue(node, place(false)))
      if (isFlow) lines.push(fn(`flow_${node.n}`, [stepped(place(sole), wired ? 'wired' : ''), after()]))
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
      const c = steppedConfig(lit(config), inputsOf(drawnInputs(node)))
      const cut = `${use('split')}(${c}, { ${cells.join(', ')} }, ${other})`
      if (isValue) lines.push(drawnValue(node, cut))
      if (isFlow) lines.push(fn(`flow_${node.n}`, [cut, after()]))
    } else if (
      node.type === 'app' &&
      ['render/text', 'render/color', 'render/gradient', 'render/svg'].indexOf(node.keyword) >= 0
    ) {
      const inputs = inputsOf(drawnInputs(node))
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
      const call = `${use(node.keyword === 'render/color' ? 'fill' : node.keyword.slice(7))}(${c})`
      if (isValue) {
        // Text handed no picture to draw into answers with its letters alone, cropped (helpers `textPicture`).
        const alone =
          node.keyword === 'render/text' && !(appInputs[node.id] || []).some((i) => i.field === 'inputImage')
        lines.push(
          alone
            ? valueOf(node, '', inputs, (given) => `${use('textPicture')}(${over(lit(node.config), given)})`)
            : drawnValue(node, call)
        )
      }
      if (isFlow) lines.push(fn(`flow_${node.n}`, [stepped(call, inputs), after()]))
    } else if (node.type === 'app' && node.keyword === 'render/opacity') {
      // From a flow it fades its room and reads no picture; asked for its picture, a copy of the one it is given.
      const c = over(lit(node.config), inputsOf(drawnInputs(node, 'image')))
      if (isValue) {
        const inputs = inputsOf(appInputs[node.id])
        lines.push(valueOf(node, '', inputs, (given) => `${use('opacity')}(${over(lit(node.config), given)})`))
      }
      if (isFlow)
        lines.push(
          fn(`flow_${node.n}`, [
            stepped(`${use('opacity', 'fade')}(${c})`, inputsOf(drawnInputs(node, 'image'))),
            after(),
          ])
        )
    } else if (node.type === 'app' && node.keyword === 'render/zoomPan') {
      let picture = '() => null'
      const rest: GraphInput[] = []
      for (const input of ordered(appInputs[node.id])) {
        if (input.field === 'image' && input.inline) picture = `() => ${producer(input)}`
        else if (input.field === 'image') {
          valueNodes[input.source] = true
          picture = `value_${nodeOf(input.source).n}`
        } else if (input.field !== 'inputImage') rest.push(input)
      }
      // How large it asks a photo node for its picture (`asks`): not when it
      // draws into a picture it is handed.
      const a =
        node.config.inputImage == null && !(appInputs[node.id] || []).some((i) => i.field === 'inputImage')
          ? asks(node, zoomOf(node), true)
          : '0'
      const config: Record<string, any> = { ...node.config }
      delete config.image
      delete config.inputImage
      const inputs = inputsOf(rest)
      const draw = `${use('zoomPan')}(${node.n}, ${over(lit(config), inputs)}, ${picture}, ${a})`
      if (isValue) lines.push(drawnValue(node, draw))
      if (isFlow) lines.push(fn(`flow_${node.n}`, [stepped(draw, inputs), after()]))
    } else if (node.type === 'app' && node.keyword === 'data/chromiumScreenshot') {
      fail(node, 'Chromium Screenshot: a web page needs a browser on the frame, and no app has one: not written as an app yet.')
    } else if (node.type === 'app' && PICTURES.indexOf(node.keyword) >= 0) {
      const inputs = inputsOf(appInputs[node.id])
      const config: Record<string, any> = { ...node.config }
      const make = MAKES[node.keyword] as string
      let flow = ''
      if (node.keyword === 'data/newImage') {
        // What its flow draws is drawn into the picture (helpers `into`).
        if (typeof config.renderNext === 'string') flow = flowCall(config.renderNext).slice(0, -2)
        delete config.renderNext
      }
      lines.push(
        valueOf(node, '', inputs, (given) => `${use(make)}(${over(lit(config), given)}${flow ? `, ${flow}` : ''})`)
      )
      if (isFlow) lines.push(fn(`flow_${node.n}`, [stepped(`value_${node.n}()`, inputs), after()]))
    } else if (node.type === 'app' && node.keyword === 'data/downloadImage') {
      const key = node.config.metadataStateKey
      if (
        (key !== undefined && key !== '' && key !== null) ||
        (appInputs[node.id] || []).some((i) => i.field === 'metadataStateKey')
      )
        fail(node, 'Download Image with a state key for its metadata: not written as an app yet.')
      const inputs = inputsOf(appInputs[node.id])
      lines.push(
        valueOf(node, 'fit', inputs, (given) => `${use('download')}(${node.n}, fit, ${over(lit(node.config), given)})`)
      )
      if (isFlow) lines.push(fn(`flow_${node.n}`, [after()]))
    } else if (node.type === 'app' && node.keyword === 'data/localImage') {
      const inputs = inputsOf(appInputs[node.id])
      lines.push(
        valueOf(
          node,
          'fit',
          inputs,
          (given, again) =>
            `${use('localImage')}(${node.n}, fit, ${over(lit(node.config), given)}${again ? `, ${again}` : ''})`
        )
      )
      if (isFlow) lines.push(fn(`flow_${node.n}`, [after()]))
    } else if (node.type === 'app' && node.keyword === 'data/downloadUrl') {
      const inputs = inputsOf(appInputs[node.id])
      // Wired only into fields that read bytes as they come (byteIter), the
      // body is a stream, as the graph handed them its spool; any other
      // reader gets the text.
      const takers: boolean[] = []
      for (const table of [appInputs, codeInputs]) {
        for (const target of Object.keys(table)) {
          for (const input of table[target] || []) {
            if (input.inline || input.source !== node.id) continue
            const fields = table === appInputs && modules[target] ? mod(target).config.fields : null
            takers.push(
              Array.isArray(fields) &&
                fields.some(
                  (f: any) =>
                    isObject(f) && f.name === input.field && isObject(f.capabilities) && f.capabilities.byteIter != null
                )
            )
          }
        }
      }
      if (takers.length > 0 && takers.every((taker) => taker)) {
        const made = valueOf(
          node,
          '',
          inputs,
          (given) => `${use('webStream')}(${node.n}, ${over(lit(node.config), given)})`
        )
        lines.push(made.replace(`const value_${node.n} =`, `const fresh_${node.n} =`))
        lines.push(`const value_${node.n} = () => G.again(fresh_${node.n}())`)
      } else {
        lines.push(valueOf(node, '', inputs, (given) => `${use('webText')}(${over(lit(node.config), given)})`))
      }
      if (isFlow) lines.push(fn(`flow_${node.n}`, [stepped(`value_${node.n}()`, inputs), after()]))
    } else if (node.type === 'scene') {
      if (isValue) fail(node, 'A scene node used for its value (a picture handed on): not written as an app yet.')
      // A scene inside this one is a <Scene>: what the node's config gave it are its props.
      // wakes: false, the tag's own word (no state of the scene's): it is drawn when it is
      // due on a pass something else asked for, and never brings this scene forward. A
      // scene node rendered at most as often as the scene holding it; a split the drawer
      // generated follows its panels whatever they say (settings.splitScreenLayout).
      const inputs = inputsOf(appInputs[node.id])
      const props = over(lit({ ...node.config, id: node.keyword, wakes: false }), inputs)
      lines.push(fn(`flow_${node.n}`, [stepped(`${use('put')}({ type: 'Scene', props: ${props} })`, inputs), after()]))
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
  // program guarded both at run time; written out they would never end.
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
    if (event === 'render' || event === 'init') continue
    // An event node with nothing after it listens all the same: its event
    // reaches the scene (docs/events.md: input reaches a scene only under
    // the names it listens for), and nothing runs.
    heard.push(event)
    if (flows.length > 0) cases.push(`    case ${lit(event)}:\n      ${flows.join('\n      ')}\n      break`)
  }
  const forwards: string[] = []
  const listening: { node: GraphNode; names: string[]; all: boolean }[] = []
  for (const node of moduleNodes) {
    const events = mod(node.id).config.events
    if (!Array.isArray(events) || events.length === 0) continue
    const names = events.filter((name: any) => typeof name === 'string' && name !== '*')
    const all = events.indexOf('*') >= 0
    if (all) hearsAll = true
    for (const name of names) if (heard.indexOf(name) < 0) heard.push(name)
    listening.push({ node, names, all })
  }
  for (const { node, names, all } of listening) {
    // What "*" hears is the events contract's, which nothing here reads. An
    // event that reaches this app is one of that module's names or came
    // through "*", so the module hears it, unless another node named it:
    // then nothing here can tell whether "*" would have brought it.
    if (all && heard.some((name) => names.indexOf(name) < 0))
      fail(node, 'An app that hears "*" beside an event another node hears by name: not written as an app yet.')
    const test = all ? '' : `if (${lit(names)}.includes(context.event)) `
    forwards.push(
      `${test}kept = G.call(${mod(node.id).name}, 'onEvent', ${moduleApp(node, `config_${node.n}`, true)}, ''${moduleContext(node)}) === true || kept`
    )
  }
  if (heard.length > 0 || forwards.length > 0) {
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
  if (used.paint || used.image || used.keep) helpers += `const SCALED = ${scaled ? 'true' : 'false'}\n`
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
  // Local Image's reach: a folder anywhere on the frame.
  if (used.localImage && permissions.indexOf('files') < 0) permissions.push('files')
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
  // A name beside "*" is heard by its name: "*" leaves out motion and the old names.
  if (hearsAll) config.events = ['*'].concat(heard)
  else if (heard.length > 0) config.events = heard
  // What this app is, for whoever holds the graph (`writtenFrom` below): the
  // last key, so the config without it reads as it did when it was summed.
  const as = filesSum(files, config)
  config.written = { from: checksum(JSON.stringify(scene)), as }
  files['config.json'] = JSON.stringify(config, null, 2)

  const written: Record<string, any> = {}
  for (const key of Object.keys(scene)) {
    if (key !== 'nodes' && key !== 'edges' && key !== 'apps' && key !== 'app') written[key] = scene[key]
  }
  written.app = GRAPH_APP_KEY
  written.apps = { [GRAPH_APP_KEY]: { sources: files } }
  return { scene: written, problems, notes }
}

// A sum of a text, sixteen hex digits: two 32-bit sums of its characters.
// It tells one text from another by accident, never by intent: nothing is
// decided by it that a frame could not decide for itself.
const checksum = (text: string): string => {
  let a = 0x811c9dc5
  let b = 0x9e3779b9
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul((b << 5) | (b >>> 27), 0x5bd1e995) ^ c
  }
  const hex = (n: number): string => ('0000000' + (n >>> 0).toString(16)).slice(-8)
  return hex(a) + hex(b)
}

// The sum of a written app's files: every file but config.json by its name,
// and the config as an object without `written`.
const filesSum = (files: Record<string, any>, config: Record<string, any>): string => {
  const names = Object.keys(files)
    .filter((name) => name !== 'config.json')
    .sort()
  let text = JSON.stringify(config)
  for (const name of names) text += '\n' + name + '\n' + String(files[name])
  return checksum(text)
}

/**
 * What a scene written by `graphToApp` says of itself (its config.json's
 * `written`), or null for any other scene: `from`, the sum of the scene it
 * was written from, and `untouched`, whether its files are still the ones
 * written. A plane that reads back what a frame holds knows by it that the
 * frame holds the plane's own graph, whichever version of this file wrote
 * the app, and that nobody changed the app since. `graphSum` is the same
 * sum of a graph one holds.
 */
export function writtenFrom(scene: any): { from: string; untouched: boolean } | null {
  if (!isObject(scene) || scene.app !== GRAPH_APP_KEY || !isObject(scene.apps)) return null
  const entry = scene.apps[GRAPH_APP_KEY]
  const files = isObject(entry) ? entry.sources : null
  if (!isObject(files) || typeof files['config.json'] !== 'string') return null
  let config: any = null
  try {
    config = JSON.parse(files['config.json'])
  } catch (error) {
    return null
  }
  const stamp = isObject(config) ? config.written : null
  if (!isObject(stamp) || typeof stamp.from !== 'string' || typeof stamp.as !== 'string') return null
  delete config.written
  return { from: stamp.from, untouched: filesSum(files, config) === stamp.as }
}

/** The `from` a scene written from `scene` carries. */
export function graphSum(scene: any): string {
  return checksum(JSON.stringify(scene))
}
