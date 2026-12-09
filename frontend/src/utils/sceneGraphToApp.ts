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
// The built-in apps that draw from a flow, each into the room it is in (a scene node does too).
const DRAWING = [
  'render/image',
  'render/split',
  'render/text',
  'render/color',
  'render/gradient',
  'render/svg',
  'render/opacity',
]
// The built-in apps whose value is a picture made of what they are given.
const PICTURES = ['data/newImage', 'data/resizeImage', 'data/rotateImage']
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
export const enter = (a, c) => {
  app = a
  context = c
  pass++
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
// One no image node asked for (a picture to resize, to turn, to draw into)
// is decoded apart, as the graph's node was: the canvas is taken first, or
// the fetch would decode into it (a scene that is one app is offered its
// canvas, and the first fetch with no fit of its own takes the offer).
const fetching = (call, what, o) => {
  if (!fitNow || (o && o.keep) || apart) {
    if (!(o && o.keep)) api.canvas()
    return call(what, o)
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
let room = null
let top = null
let lone = true
let ui = []
let canvas = null
let laid = null
let apart = false
const isRef = (v) => v != null && v.__frameosType == 'imageRef'
const here = () => room || [0, 0, top.imageWidth, top.imageHeight]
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
    api.draw(canvas, v, { box: r || undefined, fit: !apart })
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
  api.draw(onto(), svg, { box: room || undefined, fit: !apart })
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
  if (failed) api.error(said(failed))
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
  if (failed) api.error(said(failed))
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
// places it (frameos.placeImage with a placement: the app's own code).
// Stretched is what the scene does with its app's picture, and one of the
// canvas's size was fitted where it was made: those are the scene's as they are.
const place = (v, fit) => {
  const s = SCALED ? app.frame.scale || 1 : 1
  const W = context.imageWidth
  const H = context.imageHeight
  if (fit == 'stretch' || !W || !H || (v.width / s == W && v.height / s == H)) return null
  return api.placeImage(v, { placement: fit })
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
// Image app places it (frameos.placeImage with a placement: the app's own
// code), under the node's offsets and blend mode (\`o\`) when it has any.
// Alone in a render (\`sole\`) it is the scene's picture as it comes; beside
// others a photo goes into its box of the canvas, an SVG is drawn there and a
// UI waits.
const place = (v, fit, o) =>
  api.placeImage(v, { placement: fit, ...o, box: room || undefined, into: apart ? canvas : undefined })
export const image = (fit, make, sole, o) => {
  let v
  const was = lone
  sole = sole && !apart
  lone = !!sole
  placed = 0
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
  return api.picture(Math.round(W * s), Math.round(H * s))
}
// What a node made, as a picture to hand on: a photo as it is, SVG of a size
// in one of that size, any other SVG and a UI in one as large as the room.
export const pictureOf = (v) => {
  if (v == null) throw new Error('No image provided.')
  if (isRef(v)) return v
  return into(v.width > 0 && v.height > 0 ? api.picture(v.width, v.height) : blank(), () => put(v))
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
  const p = api.picture(
    read(c.width, 'i', 0) || Math.round(W * s),
    read(c.height, 'i', 0) || Math.round(H * s),
    read(c.color, 's', '#ffffff'),
    read(c.opacity, 'f', 1)
  )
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
  return api.placeImage(v, { into: api.picture(w, h), placement: fit, blend: 'overwrite', fit: false })
}
`,
  },
  rotate: {
    needs: ['pictures', 'read'],
    code: `// Rotate image: the picture turned about its middle (frameos.picture: the app's own code).
export const rotate = (c) => api.picture(pictureOf(c.image), { rotate: read(c.rotationDegree, 'f', 0) })
`,
  },
  opacity: {
    needs: ['pictures', 'read'],
    code: `// Opacity: from a flow, what is in the room made that much clearer; asked for
// its picture, a copy of the one it is given (a clear one without).
export const fade = (c) => api.fade(onto(), read(c.opacity, 'f', 1), room || undefined)
export const opacity = (c) => (c.image == null ? blank() : api.picture(pictureOf(c.image), { opacity: read(c.opacity, 'f', 1) }))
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
// Split: a grid of cells (frameos.split: the Split app's), each a room of the
// one the node is in and the flow that draws there.
export const split = (c, cells, other) => {
  const rows = read(c.rows, 'i', 1)
  const columns = read(c.columns, 'i', 1)
  if (rows <= 0 || columns <= 0) throw new Error('Grid: Invalid ' + (rows <= 0 ? 'rows' : 'columns') + ' value')
  const boxes = api.split({ rows, columns, gap: c.gap, margin: c.margin, widthRatios: c.width_ratios, heightRatios: c.height_ratios, ...box() })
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
export const fill = (c) => api.clear(onto(), read(c.color, 's', '#ffffff'), room || undefined)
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
      message.split('\\n').map((line) => el('', line))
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
  localImage: {
    needs: ['frameosForP', 'read', 'errorPicture'],
    code: `// Local Image: the pictures of a folder of the frame, one each time it is
// asked, by name or dealt at random (every picture once a round), the node's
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
// The list dealt out by a number: the same order for the same number.
const dealt = (list, seed) => {
  const out = list.slice()
  let a = seed >>> 0
  for (let i = out.length - 1; i > 0; i--) {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), a | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    const j = ((t ^ (t >>> 14)) >>> 0) % (i + 1)
    const swap = out[i]
    out[i] = out[j]
    out[j] = swap
  }
  return out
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
  // Where the node is: after the picture it showed last while that is still
  // there, else at its counter, which a new folder or search starts again
  // (by name from the state key, when it has one).
  let m = api.recall('/local/' + id)
  if (!m || m.path !== path || m.search !== search)
    m = { path, search, counter: !random && counterKey ? Math.trunc(+app.state[counterKey]) || 0 : 0 }
  if (random) {
    // Dealt anew when the folder holds other pictures than the round was dealt from.
    const mark = n + ':' + files[0] + ':' + files[n - 1]
    if (m.mark !== mark) {
      m.mark = mark
      m.seed = Math.floor(Math.random() * 0x100000000)
    }
    files = dealt(files, m.seed)
  } else {
    // By name whatever its case, as a file browser lists them.
    files = files
      .map((f) => [f.toLowerCase(), f])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
      .map((p) => p[1])
  }
  const last = m.file == null ? -1 : files.indexOf(m.file)
  const same = (again || context.repainting) && last >= 0
  let at = same ? last : last >= 0 ? (last + 1) % n : (((m.counter | 0) % n) + n) % n
  if (!same) {
    // A file with nothing in it is no picture: the next one.
    let tries = 0
    while (!(api.assetSize(files[at], where) > 0)) {
      if (++tries >= n) return none()
      at = (at + 1) % n
    }
    m.counter = (at + 1) % n
    if (counterKey) api.setState(counterKey, m.counter)
    api.log('Loading image: ' + whole(files[at]))
  }
  const file = files[at]
  // It moves on before the picture is read: one that cannot be read does not stall the node.
  m.file = file
  api.remember('/local/' + id, m)
  const was = fitNow
  fitNow = INTO.indexOf(' ' + fit + ' ') >= 0 ? fit : ''
  let v
  try {
    v = fetching(api.loadAssetImage, file, metaKey ? { ...where, exif: true } : where)
  } finally {
    fitNow = was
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
      index: at,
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
// the interpreter. A picture the runtime holds for one render is good for
// that render (\`pass\`): one picture for every node that takes it, as the
// graph handed them the one it kept, and made again at the next. One a fetch
// put straight into its node's room of the canvas (\`placed\`) is no picture
// to hand on. A cache that is still good while its picture was the last
// render's has the node make the same value again (\`again\`: Local Image
// then loads the photo it showed and does not step on), and keeps the time
// the first was made: the program's remakingCachedValue.
const kept = {}
export const cached = (id, seconds, expr, key, make) => {
  const k = kept[id]
  const now = Date.now()
  const same = k && (expr === undefined || k.expr === expr) && (key === undefined || k.key === key)
  const inTime = k && (seconds == null || now <= k.at + seconds * 1000)
  if (same && (k.pass ? k.pass == pass : inTime)) return k.value
  const again = !!(same && k.pass && inTime)
  const value = make(again)
  const held = value != null && value.__frameosType == 'imageRef'
  kept[id] = { at: again ? k.at : now, expr, key, value, pass: held ? (value.id === placed ? -1 : pass) : 0 }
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

  /** Whether a node's value is wired into another node. */
  const handedOn = (id: string): boolean =>
    [appInputs, codeInputs].some((table) =>
      Object.keys(table).some((target) => (table[target] || []).some((i) => !i.inline && i.source === id))
    )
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
  // An app.tsx when a module of the graph is one: its UI is laid out at the render scale.
  const scaled = Object.keys(modules).some((id) => mod(id).scaled)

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
        `  return ${use('cached')}(${node.n}, ${seconds}, ${expr}, JSON.stringify(inputs), ${made('inputs')})\n}`
      )
    }
    return `const value_${node.n} = (${params}) => ${use('cached')}(${node.n}, ${seconds}, ${expr}, undefined, ${made(inputs)})`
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
      const place = (alone: boolean): string =>
        !painted
          ? `${use('image')}(${fit}, ${picture})`
          : picture === '() => null'
            ? `${use('errorPicture', 'noImage')}()`
            : `${use('imageP', 'image')}(${fit}, ${picture}${o ? `, ${alone}, ${o}` : alone ? ', true' : ''})`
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
    } else if (node.type === 'app' && PICTURES.indexOf(node.keyword) >= 0) {
      const inputs = inputsOf(appInputs[node.id])
      const config: Record<string, any> = { ...node.config }
      let make = node.keyword === 'data/resizeImage' ? 'resize' : 'rotate'
      let flow = ''
      if (node.keyword === 'data/newImage') {
        make = 'newImage'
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
      lines.push(valueOf(node, 'fit', inputs, (given) => `${use('download')}(fit, ${over(lit(node.config), given)})`))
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
      const inputs = inputsOf(appInputs[node.id])
      const props = over(lit({ ...node.config, id: node.keyword }), inputs)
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
