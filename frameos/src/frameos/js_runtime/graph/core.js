// The graph interpreter: runs a scene's nodes and edges (docs/graph-interpreter.md).
//
// A scene of nodes is a scene that is one app, and this is the app: what its
// get() draws is what the nodes say. Nothing is written or compiled of the
// graph: `link` makes a function a node, each when it is first asked for, over
// the same `frameos` calls any app has. The scene's own apps are its modules
// (js_graph.nim loads them), its code nodes functions compiled one by one.
//
// A global script whose value is a function: `(scaled) => K`. Read as text by
// js_graph.nim (compactJs: no template literal, a comment is a whole line),
// in the firmware as bytecode. The other files here are its parts, read only
// for a scene that has a node of theirs: `(K, S) => functions`, put in K.
"use strict";
(scaled) => {
const api = frameos
// What a run is at. `room` is where the node now running draws, [x, y, width,
// height] in the app's pixels, null for the whole canvas: a split's cell is a
// room. `canvas` is the picture drawn into: the canvas of the render once a
// node took it, or a picture of the app's own (`apart`). A UI an app returned
// waits in `ui`, a [room, element] each: it is what the render returns, laid
// over the canvas, so its handlers live. `at` is the node that runs: what it
// throws leaves it there, so the log names the node that failed.
const S = {
  app: null, context: null, top: null, room: null, canvas: null, ui: [], apart: false,
  lone: true, placed: 0, fit: "", keeping: false, kept: 0, bounds: null, pass: 0, rendering: 0, at: 0, short: 0, deep: 0, gone: null,
}
const K = {}
const said = (e) => (e && e.message) || String(e)
// A node's name, and the id the scene's JSON gave it (the editor puts an error on it).
const names = {}, sources = {}
const tell = (event, id, e, more) =>
  jsGraph(0, { event, nodeId: id, sourceNodeId: sources[id], error: said(e), stacktrace: (e && e.stack) || "", ...more })
// A node's own lines in the log, under its number and name as an app's are.
const line = (kind, id, more, tail) => jsGraph(0, { event: kind + ":" + id + (names[id] ? ":" + names[id] : "") + (tail ? ":" + tail : ""), nodeId: id, sourceNodeId: sources[id], ...more })
const words = (a) => a.map((x) => (typeof x == "string" ? x : x instanceof Error ? said(x) : JSON.stringify(x))).join(" ")
const note = (message) => line("error", S.at, { error: message })
const logged = (message) => line("log", S.at, { message })

// ---- values

// A value as a field of this type holds it (values.nim valueFromJsonByType).
const typed = (type, v) => {
  switch (type) {
    case "": return v
    case "integer": return typeof v == "number" ? Math.trunc(v) : typeof v == "string" && /^[+-]?\d+$/.test(v) ? parseInt(v, 10) : 0
    case "float": return typeof v == "number" ? v : typeof v == "string" && v !== "" && v.trim() === v && !isNaN(+v) ? +v : 0
    case "boolean": return typeof v == "boolean" ? v : typeof v == "string" && /^(true|1|yes|y)$/i.test(v)
    case "json": return v === undefined ? null : v
    case "color": return typeof v == "string" ? v : "#000000"
  }
  return typeof v == "string" ? v : v === undefined ? "" : JSON.stringify(v)
}
const TYPED = ["integer", "float", "boolean", "string", "text", "select", "json", "color"]
const ZERO = { integer: 0, float: 0, boolean: false, string: "", text: "", select: "", color: "#000000" }
// A field of a built-in app, in its kind (s string, b boolean, j JSON, f a
// number, i an integer), its default when nothing is set.
const read = (x, t, d) => {
  if (x == null) return d
  if (t == "s") return String(x)
  if (t == "b") return typeof x == "string" ? /^(true|1|yes|y)$/i.test(x) : !!x
  if (t == "j") return x
  const n = +x
  return x === "" || n != n ? d : t == "f" ? n : Math.trunc(n)
}
const obj = (v) => (v != null && typeof v == "object" && !Array.isArray(v) ? v : {})
// A snippet of the scene's own (an edge's, a cache's): its value, or nothing when it throws.
const inline = (f, id) => {
  try {
    return f(S.app.state, {}, S.context)
  } catch (e) {
    tell("interpreter:jsError", id, e)
    return null
  }
}

// ---- drawing

const scale = () => (scaled ? S.app.frame.scale || 1 : 1)
const isRef = (v) => v != null && v.__frameosType == "imageRef"
const isUi = (v) => typeof v.type == "string" && v.type != "svg" && v.props != null
const here = () => S.room || (S.top ? [0, 0, S.top.imageWidth, S.top.imageHeight] : [0, 0, S.app.frame.width, S.app.frame.height])
// The room in the panel's pixels.
const sized = () => {
  const s = scale(), [, , w, h] = here()
  return [Math.round(w * s), Math.round(h * s)]
}
const box = () => ({ box: S.room || undefined })
const el = (className, children) => ({ type: "div", props: { className, children } })
const meets = (a, b) => !a || !b || (a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3])
// The canvas, for a node that draws in its room now. A UI that waits there is
// drawn first (and takes no presses any more).
const onto = () => {
  const c = S.canvas || api.canvas()
  if (!c) throw new Error("This render has no canvas to draw into")
  S.canvas = c
  S.ui = S.ui.filter(([r, v]) => !meets(r, S.room) || v.type == "Scene" || void api.draw(c, v, { box: r || undefined, autoFit: !S.apart }))
  return c
}
// An error in words where the node's picture would be (utils/image.nim renderErrorInto).
const wrong = (message, fitted) => jsGraph(4, onto(), message, S.room, !!fitted && !S.apart)
// A picture an app made, in the room: a UI waits, SVG is drawn.
const put = (v, sole) => {
  if (sole || isUi(v)) return S.ui.push([S.room, v])
  if (!api.draw(onto(), typeof v.svg == "string" ? v.svg : v, { box: S.room || undefined, autoFit: !S.apart }))
    wrong("The SVG could not be drawn", true)
}
const at = (name, n) => (n < 0 ? "-" : "") + name + "-[" + Math.abs(n) + "px]"
// What waited, as the render's picture: one over the whole canvas as it is,
// others a UI of boxes over the canvas.
const laid = (all) =>
  all.length == 1 && !all[0][0] ? all[0][1]
    : el("relative w-full h-full", all.map(([r, v]) =>
      el((r ? "absolute " + at("left", r[0]) + " " + at("top", r[1]) + " w-[" + r[2] + "px] h-[" + r[3] + "px]" : "absolute inset-0") +
          " overflow-hidden flex",
        v.type == "Scene" ? v : { ...v, props: { ...v.props, className: "w-full h-full " + (v.props.className || "") } })))
// A picture of the app's own for what `flow` draws: the canvas while it runs, its whole the room.
const into = (p, flow) => {
  if (!isRef(p)) throw new Error("No picture to draw into")
  const s = scale(), was = { ...S }, w = p.width / s, h = p.height / s
  S.canvas = p
  S.room = [0, 0, w, h]
  S.ui = []
  S.apart = true
  S.context = { __proto__: S.context, imageWidth: w, imageHeight: h, targetWidth: w, targetHeight: h, round: false }
  try {
    flow()
    S.room = null
    onto()
  } finally {
    for (const k of ["canvas", "room", "context", "ui", "apart"]) S[k] = was[k]
  }
  return p
}
// The size asked, held to what a decoded picture may have here: beside a
// 13.3" canvas on 8 MB there is no room for a second one.
const bounded = (w, h) => jsGraph(7, w, h)
// A clear picture as large as the room.
const blank = () => {
  const [width, height] = bounded(...sized())
  return api.picture({ width, height })
}
// A picture that has been drawn from for the last time, let go before the next is made.
const drop = (v, own) => own && isRef(v) && jsGraph(10, v)
// What a node made, as a picture to hand on.
const pictureOf = (v) => {
  if (v == null) throw new Error("No image provided.")
  if (isRef(v)) return v
  if (v.words != null) {
    const p = blank()
    jsGraph(4, p, v.words)
    return p
  }
  if (v.type != "svg" && typeof v.svg != "string" && !isUi(v)) return jsGraph(3, v, ...bounded(...sized()))
  const [width, height] = bounded(...(v.width > 0 && v.height > 0 ? [v.width, v.height] : sized()))
  return into(api.picture({ width, height }), () => put(v))
}
// A picture turned or made clearer. `own`: it is nobody else's, and is changed
// where it is, or let go once it is copied. A copy there is no room for is of
// the picture made smaller, which the node that shows it stretches.
const changed = (v, own, how) => {
  const { opacity, rotate } = how, half = Math.abs(rotate) == 180
  const within = (p) => (rotate ? half && jsGraph(9, p) : opacity === undefined || api.fade(p, { opacity }))
  if (own && within(v)) return v
  const [width, height] = jsGraph(7, v.width, v.height, rotate && !half ? 1 : 0)
  let from = v
  if (width != v.width || height != v.height) {
    from = api.placeImage(api.picture({ width, height }), v, { fit: "stretch", blend: "overwrite", autoFit: false })
    drop(v, own)
    if (within(from)) return from
    own = true
  }
  const made = api.copyImage(from, how)
  drop(from, own && made)
  return made
}
// A node's error as its picture: its words, painted where they are shown. A
// picture of them as large as the room is made only for a node that works on
// one: beside a 13.3" canvas there is no room for it.
const errorPicture = (words) => ({ words })
// Render Image's draw, the app's own (frameos.placeImage with a fit).
const place = (v, fit, o) => api.placeImage(S.apart ? S.canvas : null, v, { fit, ...o, box: S.room || undefined })
// The size a photo node is asked for its picture at by the node that shows it
// through the ones between (`asks` in link): [width, height (0: the room's),
// turned, times, the photo node]. One already asked of that node stands.
const asking = (a) => {
  if (S.bounds && S.bounds[2] === a[4]) return S.bounds
  const [W, H] = sized()
  let w = a[0] || W, h = a[1] || H
  if (a[2]) [w, h] = [h, w]
  return a[3] > 1 ? [Math.ceil(w * a[3]), Math.ceil(h * a[3]), a[4]] : [w, h, a[4]]
}
// Render Image: its picture, placed in the room. Alone in a render it is the
// scene's picture as it comes; beside others a photo is decoded into its box
// of the canvas. What made the picture failing is an error in its place.
// `own`: the picture is nobody else's.
const image = (id, fit, make, sole, o, a, own) => {
  let v
  const was = S.lone, before = S.bounds
  sole = sole && !S.apart
  S.lone = !!sole
  S.placed = 0
  if (a) S.bounds = asking(a)
  try {
    // Under an offset or a blend mode the picture is made as it is and placed below.
    v = make(o ? "" : fit)
  } catch (e) {
    tell("interpreter:setField:error", S.at, e, { input: "image", of: id })
    S.at = id
    return wrong(said(e), true)
  } finally {
    S.lone = was
    S.bounds = before
  }
  if (v == null) {
    note("Error rendering image: No image provided.")
    return wrong("Error rendering image: No image provided.")
  }
  if (v.words != null && !o) return wrong(v.words, true)
  const drawing = v.type == "svg" || typeof v.svg == "string" || isUi(v)
  if (!isRef(v) && (o || !(sole || drawing))) v = pictureOf(v)
  if (!isRef(v)) return put(v, sole)
  if (sole) {
    // Stretched is what the scene does with its app's picture; one of the
    // canvas's size was fitted where it was made.
    const [W, H] = sized()
    if (o || !(fit == "stretch" || !W || !H || (v.width == W && v.height == H))) {
      const r = place(v, fit, o)
      if (r) drop(v, own)
      v = r || v
    }
    S.canvas = v
    return
  }
  // In its box already when the fetch that made it was given one (fetching).
  if (v.id !== S.placed) {
    onto()
    const r = place(v, fit, o)
    drop(v, own && r)
    v = r
  }
  if (v == null) throw new Error("The picture could not be placed")
  S.canvas = v
}

// ---- a photo, fetched for the node that shows it

// A photo fetched while a node's cache makes its value is one the runtime
// keeps (`keep`), so the renders the cache holds draw it with nothing decoded:
// under cover a picture of the room's size, for a view that moves over it the
// photo whole at the size asked, under contain and stretch a clear picture of
// the room's size it is decoded into, and under any other placement the photo
// whole. `S.kept` is that picture, or -1 when there was no room to keep one.
const refOf = (r) => r && (r.image || (r.id ? r : null))
const keepFor = (call, what, o, w, h, more) => {
  // (`spare`: never in the place of one kept for another node, and with room left beside it.)
  // One that comes whole is kept once it is there, while the frame affords it.
  const asked = { ...o, ...more, spare: true, width: w, height: h }, whole = !!asked.whole
  asked.keep = !whole
  const r = call(what, asked), p = refOf(r)
  S.kept = p && (!whole || api.keepImage(p)) ? p.id : -1
  return p || (r && r.error && r.error.indexOf("no room") != 0) ? r : undefined
}
const keeps = (o) => S.keeping && !S.kept && !(o && (o.keep || o.fit || o.box || o.whole || o.colors))
const keptAs = (call, what, o, w, h) => {
  if (S.fit != "contain" && S.fit != "stretch") return keepFor(call, what, o, w, h, S.fit == "cover" ? { fit: "cover" } : { whole: true })
  // (Only beside room for as much again: else it is decoded into the canvas, at every render.)
  const [bw, bh] = jsGraph(7, w, h, 1)
  if (bw != w || bh != h) return
  const into = api.picture({ width: w, height: h })
  const r = call(what, { ...o, fit: S.fit, into }), p = refOf(r)
  if (p) S.kept = api.keepImage(p) ? p.id : -1
  return r
}
// A fetch an app of the graph makes, placed as the image node it feeds says:
// alone in a render under that fit, beside others in the box of the canvas
// (or of the picture drawn into) that is its node's room. One no image node
// asked for is decoded apart: the canvas is taken first, or the fetch would
// decode into it.
const fetching = (call, what, o, id) => {
  const own = o && (o.keep || o.fit || o.box || o.whole)
  if (S.bounds && S.bounds[2] === id && !own) {
    api.canvas()
    const [width, height] = S.bounds, asked = { ...o, whole: true, width, height }
    const r = keeps(o) ? keepFor(call, what, asked, width, height) : undefined
    return r !== undefined ? r : call(what, asked)
  }
  if (!S.fit || (o && o.keep)) {
    if (!(o && o.keep)) api.canvas()
    return call(what, o)
  }
  if (keeps(o)) {
    const r = keptAs(call, what, o, ...sized())
    if (r !== undefined) return r
  }
  if (S.lone && !S.apart) return call(what, S.fit == "stretch" || (o && o.fit) ? o : { ...o, fit: S.fit })
  onto()
  const [x, y, w, h] = here(), b = o && o.box
  const placed = { ...o, fit: (o && o.fit) || S.fit, box: b ? [x + b[0], y + b[1], b[2], b[3]] : [x, y, w, h] }
  if (S.apart) placed.into = S.canvas
  const r = call(what, placed), p = refOf(r)
  // (What is not decoded into a picture of the app's own comes back as it is, for its image node to place.)
  if (p && (!S.apart || p.id === S.canvas.id)) {
    S.placed = p.id
    if (S.apart) jsGraph(8, p, placed.box)
  }
  return r
}
// `frameos` as one node's app sees it: what it fetches is its node's, what it
// remembers its own. (js_graph.nim puts the call before the app's files.)
globalThis.__frameosFor = (id) => ({
  __proto__: api,
  fetchImage: (url, o) => fetching(api.fetchImage, url, o, id),
  loadAssetImage: (path, o) => fetching(api.loadAssetImage, path, o, id),
  remember: (key, value) => api.remember(id + ":" + key, value),
  recall: (key) => api.recall(id + ":" + key),
  log: (...a) => line("log", id, { message: words(a) }),
  error: (...a) => line("error", id, { error: words(a) }),
})

// ---- a node's cache

// What nodes keep between renders: their caches, where a view is, a stream
// read again. An interpreter let go for its memory hands it over as text
// (`save`) and the next one takes it back, so it is data and nothing else:
// a picture in it is its ref, which the runtime goes on holding.
const M = { kept: {}, turns: {}, streams: {} }
// The key of a node's inputs: a picture among them by its size alone.
const keyOf = (inputs) => JSON.stringify(inputs, (name, v) => (isRef(v) ? [v.width, v.height] : v))
// A node's value while its seconds, its expression and its inputs say it is
// still good. A picture is kept by the runtime for as long: a photo as it was
// fetched (above), any other as it is (frameos.keepImage). `own`: the picture
// of whoever took it, a room of a size under cover and one for every other
// taker. One that could not be kept is good for the render it was made in
// (`pass`); one a fetch put in its node's room (`placed`) is no picture to
// keep. A cache still good while its picture is gone has the node make the
// same value again (`again`). `whole`: a value made of inputs that failed is
// this render's alone.
const cached = (id, seconds, expr, key, make, fit, whole) => {
  let k = M.kept[id]
  const now = Date.now()
  const good = k && (expr === undefined || k.expr === expr) && (key === undefined || k.key === key) &&
    (seconds == null || now <= k.at + seconds * 1000)
  const room = S.room
  const taker = fit != "cover" || (S.bounds && S.bounds[2] === id) ? "whole" : fit + "/" + (room ? room[2] + "x" + room[3] : "")
  const release = () => {
    for (const t in k.own) api.releaseImage(k.own[t])
  }
  if (k) {
    if (k.loose && k.loose[0] != S.pass) {
      api.releaseImage({ id: k.loose[1] })
      k.loose = 0
    }
    if (!good) release()
    else if (k.own[taker] && api.hasImage(k.own[taker])) return k.own[taker]
    if (good && (k.pass ? k.pass == S.pass : !k.held)) return k.value
  }
  const again = !!good
  if (!again) k = M.kept[id] = { at: now, expr, key, own: {}, loose: 0, plain: !!k && k.plain }
  const was = [S.keeping, S.kept], short = S.short
  S.keeping = !k.plain
  S.kept = 0
  let value, mine, made = false
  try {
    value = make(again)
    made = !whole || S.short == short
  } finally {
    mine = S.kept
    ;[S.keeping, S.kept] = was
    // A node that threw is asked again at the next render, and what it kept before goes.
    if (!made) {
      release()
      if (mine > 0) api.releaseImage({ id: mine })
      delete M.kept[id]
    }
  }
  if (!made) return value
  const ref = isRef(value)
  k.held = ref && value.id === mine
  if (!k.held && mine) {
    k.plain = true
    if (mine > 0) k.loose = [S.pass, mine]
  }
  if (!k.held && mine != -1 && ref && value.id !== S.placed && api.keepImage(value)) k.held = true
  if (k.held) k.own[taker] = value
  k.value = value
  k.pass = ref && !k.held ? (value.id === S.placed ? -1 : S.pass) : 0
  return value
}

// ---- the scene's own apps

const ran = {}
const missing = {}
// The app object a module is called with: its node's. Its state and frame are
// read where they are asked for, as the scene's own are.
const appOf = (node, config) =>
  (ran[node.id] = {
    nodeId: node.id, nodeName: String(node.data.name || node.key), category: String(node.mod.config.category || ""), config,
    get state() { return S.app.state }, get frame() { return S.app.frame }, log: (...a) => line("log", node.id, { message: words(a) }), logError: (...a) => line("error", node.id, { error: words(a) }),
  })
// One of a module's functions, when it has it: one without the function its
// node calls does nothing and says so once. `fit`: how the image node it feeds
// places its picture.
const call = (node, name, a, fit) => {
  const { module, error, scaled: own } = node.mod
  if (error) throw new Error(error)
  const m = (module && module.default) || module
  if (typeof m[name] != "function") {
    if (name != "init" && !missing[node.id + name]) {
      missing[node.id + name] = 1
      note("This app has no " + name + "(), which its node in the scene calls.")
    }
    return undefined
  }
  const was = S.fit
  S.fit = fit || ""
  let c = S.context
  if (scaled && !own && S.top && scale() != 1) {
    // A .ts app beside a .tsx one: its room in the panel's pixels.
    const [w, h] = sized()
    c = { __proto__: c, imageWidth: w, imageHeight: h, targetWidth: w, targetHeight: h }
  }
  try {
    return m[name](a, fit ? { __proto__: c, targetFit: fit } : c)
  } finally {
    S.fit = was
  }
}
// Its init(), before the first call of the node: an async one goes on between renders.
const start = (node, a) => {
  if (node.started) return
  node.started = true
  const fail = (e) => tell("interpreter:nodeError", node.id, "init() failed: " + said(e))
  try {
    const r = call(node, "init", a)
    if (r && typeof r.then == "function") r.then(undefined, fail)
  } catch (e) {
    fail(e)
  }
}
const runOwn = (node, name, config, fit) => {
  const a = appOf(node, config)
  start(node, a)
  return call(node, name, a, fit)
}

// ---- the graph

const CELL = /^render_functions\[(\d+)\]\[(\d+)\]$/
const DRAWS = { "render/image": 1, "render/split": 1, "render/text": 1, "render/color": 1, "render/gradient": 1, "render/svg": 1, "render/opacity": 1, "render/zoomPan": 1 }
// These would shadow what a code node is handed.
const HIDDEN = ["state", "args", "context", "console", "getargor", "parsets", "format", "now"]
const ident = (name) => name.replace(/[^A-Za-z0-9_$]/g, "_").replace(/^[^A-Za-z_$]/, "__") || "_"
const filterOf = (v) => (v == null ? (v === null ? "null" : "") : typeof v == "object" ? JSON.stringify(v) : String(v).trim())
// A code node's value in its output's type, the type's zero when it throws.
const code = (id, type, f, args) => {
  const gone = S.gone
  S.gone = null
  if (!f) return ZERO[type] ?? null
  try {
    const v = f(S.app.state, args, S.context)
    return typed(type, v === undefined ? null : v)
  } catch (e) {
    // (What it was missing is more often why than its own line is.)
    tell("interpreter:jsError", id, e, gone && { error: said(e) + " (defaulted inputs: " + gone.join("; ") + ")" })
    return ZERO[type] ?? null
  }
}
// Which part has a node's work (js_graph.nim GraphFiles), and the parts that
// are read: each once, by the first node that needs it.
const PART = {
  "render/text": 1, "render/color": 1, "render/gradient": 1, "render/svg": 1, "render/opacity": 1, "render/split": 1,
  "data/newImage": 2, "data/resizeImage": 2, "data/rotateImage": 2, "data/qr": 2, "data/rstpSnapshot": 2, "data/downloadUrl": 2, setSceneState: 2,
  "data/downloadImage": 3, "data/localImage": 3, "render/zoomPan": 4,
}
const need = (key) => {
  const n = PART[key]
  if (n && !PART[n]) {
    Object.assign(K, jsGraph(13, n)(K, S))
    PART[n] = 1
  }
}
const link = (graph, mods) => {
  const by = {}, next = {}, ins = {}, types = {}
  // Text of the scene's as a function, compiled alone: one that does not
  // compile is its node's log line, and the rest of the scene runs.
  const compiled = (id, name, head, text) => {
    try {
      return jsGraph(5, name + ":" + id, "(state,args,context)=>{" + head + "return(" + text + "\n)}")
    } catch (e) {
      tell("interpreter:jsCompileError", id, e, { sourceKind: name })
    }
  }
  const [nodes, edges, fields] = graph
  for (let i = 0; i < fields.length; i += 2) types[fields[i]] = fields[i + 1] || "string"
  for (let i = 0; i < nodes.length; i += 3) {
    const id = nodes[i], type = nodes[i + 1], data = nodes[i + 2], mod = mods[id]
    if (mod) for (const f of obj(mod.config).fields || []) if (obj(obj(f).capabilities).byteIter) mod.bytes = { ...mod.bytes, [f.name]: 1 }
    names[id] = data.name || (mod ? data.keyword : "")
    sources[id] = data.__frameosSourceNodeId
    by[id] = { id, type, key: String(data.keyword || ""), data, config: { ...obj(data.config) }, mod }
  }
  for (let i = 0; i < edges.length; i += 4) {
    const source = edges[i], target = edges[i + 1], from = edges[i + 2], to = edges[i + 3]
    if (from == "next" && to == "prev") next[source] = target
    else if (/^(fieldInput|codeField)\//.test(to)) {
      const own = from.startsWith("code/")
      if (own || (by[source] && (from == "fieldOutput" || from == "stateOutput")))
        (ins[target] || (ins[target] = [])).push({ field: to.split("/")[1], source, own, f: own && by[target] ? compiled(target, "inline", "", from.slice(5)) : null })
    } else if (from.startsWith("field/") && to == "prev" && by[source]) by[source].config[from.slice(6)] = target
  }
  // Wired inputs first, then those written on an edge.
  for (const id in ins) ins[id] = ins[id].filter((i) => !i.own).concat(ins[id].filter((i) => i.own))
  const inputs = (id, ...without) => (ins[id] || []).filter((i) => !without.includes(i.field))
  const input = (id, field) => inputs(id).filter((i) => i.field == field).pop()

  // A node's value, and the flow from a node: each node's work made when first
  // asked for. A node asked for its value while it works on it feeds itself,
  // and a flow that comes back to a node it is running stops there.
  const V = (id) => (fit) => {
    const was = S.at, node = by[id]
    S.at = id
    if (S.deep > 64) throw new Error("Node " + id + " is nested deeper than 64 levels of producers; refusing to resolve it")
    // (Stamped with the run: an out-of-memory abort skips every `finally`.)
    if (node.working === S.pass) throw new Error("Node " + id + " depends on itself: its input is produced by a node that is still resolving it")
    node.working = S.pass
    S.deep++
    let v
    try {
      v = (node.value || (node.value = valueOf(node)))(fit)
    } finally {
      node.working = 0
      S.deep--
    }
    S.at = was
    return v
  }
  const F = (id) => id === undefined || id === null || id === "" || id === 0 ? null : () => {
    const was = S.at, ran = []
    try {
      for (let at = id; at !== undefined; at = next[at]) {
        const node = by[at]
        if (!node || node.busy === S.pass) {
          jsGraph(0, node ? { event: "interpreter:graph:cycle", atNodeId: at } : { event: "interpreter:nodeNotFound", nodeId: at })
          break
        }
        S.at = at
        node.busy = S.pass
        ran.push(node)
        ;(node.flow || (node.flow = flowOf(node)))()
      }
    } finally {
      for (const node of ran) node.busy = 0
    }
    S.at = was
  }
  const made = (i, id) => (i.own ? () => (i.f ? inline(i.f, id) : null) : V(i.source))
  // A node's config under its inputs, worked out when it is asked. An input
  // that could not be made is a log line: its field stays as the node set it,
  // a picture's is the error in words, a code node's argument its type's zero.
  const fed = (node, base, list) => {
    if (!list.length) return () => base
    const isCode = node.type == "code"
    const makes = list.map((i) => [i, isCode && i.own ? () => i.f(S.app.state, {}, S.context) : made(i, node.id)])
    const zeros = {}
    for (const a of isCode ? node.data.codeArgs || [] : []) if (a && a.name) zeros[a.name] = a.type == "image" ? null : ZERO[a.type] ?? []
    return () => {
      const c = { ...base }, gone = []
      for (const [i, make] of makes) {
        try {
          c[i.field] = make()
        } catch (e) {
          S.short++
          gone.push(i.field + " failed: " + said(e).slice(0, 200))
          tell(isCode ? "interpreter:codeArg:error" : "interpreter:setField:error", S.at, e, { [isCode ? "arg" : "input"]: i.field, of: node.id, producer: i.own ? 0 : i.source })
          S.at = node.id
          if (isCode) c[i.field] = i.field in zeros ? zeros[i.field] : []
          else if (i.field == "image") c.image = errorPicture(said(e))
        }
      }
      if (isCode && gone.length) S.gone = gone
      return c
    }
  }
  const stated = (node, field, d) => (input(node.id, field) ? null : String(node.config[field] ?? d))
  // The largest zoom a view states, at least 1; 0 when one is wired or no number.
  const zoomOf = (node) => {
    let k = 1
    for (const [key, d] of [["zoomStart", "1.0"], ["zoomEnd", "1.4"]]) {
      const v = stated(node, key, d)
      if (v === null || isNaN(+v)) return 0
      k = Math.max(k, +v)
    }
    return k
  }
  // The size a photo node is asked for its picture at, whole, by the node
  // that shows it: through a resize (its own), a quarter turn (the other way
  // round), a view (times its zoom). 0: the photo as it comes, when a size on
  // the way is not the scene's as written or the chain ends anywhere else.
  // `direct` false: a photo wired straight into an image node is placed there
  // by its fetch.
  const asks = (node, times, direct) => {
    let size = [0, 0], turned = 0
    for (let hop = 0; times && hop < 9; hop++) {
      const i = input(node.id, "image")
      if (!i || i.own) return 0
      node = by[i.source]
      if (node.type != "app" || node.mod) return 0
      if (node.key == "data/localImage" || node.key == "data/downloadImage") return hop || direct ? [...size, turned, times, node.id] : 0
      if (node.key == "data/resizeImage") {
        size = ["width", "height"].map((k) => Math.trunc(+stated(node, k, "")))
        if (!(size[0] > 0 && size[1] > 0)) return 0
        turned = 0
        times = 1
      } else if (node.key == "data/rotateImage") {
        const by = +(stated(node, "rotationDegree", "0") ?? NaN) / 90
        if (by % 1 != 0) return 0
        if (by % 2 != 0) turned ^= 1
      } else if (node.key == "render/zoomPan") times *= zoomOf(node)
      else if (node.key == "render/opacity") continue
      else return 0
    }
    return 0
  }
  // A node's value behind its cache.
  const behind = (node, base, list, make) => {
    const c = obj(node.data.cache), all = fed(node, base, list), id = node.id
    if (c.enabled !== true) return (fit) => make(all(), fit)
    const d = c.duration
    const seconds = c.durationEnabled === true ? (d == null || d === "" || isNaN(+d) ? 60 : +d) : null
    const text = c.expressionEnabled === true ? String(c.expression || "").trim() : ""
    const f = text && compiled(id, "cache", "", text)
    if (text && !f) return (fit) => make(all(), fit)
    const expr = () => (f ? JSON.stringify(inline(f, id)) : undefined)
    const whole = node.type == "code"
    if (c.inputEnabled !== true || !list.length)
      return (fit) => cached(id, seconds, expr(), undefined, (again) => make(all(), fit, again), fit, whole)
    return (fit) => {
      const c = all()
      return cached(id, seconds, expr(), keyOf(list.map((i) => c[i.field])), (again) => make(c, fit, again), fit, whole)
    }
  }
  // A module's config: its config.json's defaults under what the node set, each in its field's type.
  const configOf = (node) => {
    const values = {}, kinds = {}
    for (const f of obj(node.mod.config).fields || []) {
      if (!obj(f).name || f.name in kinds) continue
      kinds[f.name] = f.type || ""
      if ("value" in f) values[f.name] = f.value
    }
    Object.assign(values, node.config)
    for (const k in values) if (kinds[k]) values[k] = typed(kinds[k], values[k])
    return values
  }
  const baseOf = (node) => node.base || (node.base = configOf(node))
  let sole = true
  // Whether a node's picture is its one consumer's to change and let go: made
  // for it alone, and kept by no cache.
  const passing = (node) => {
    const i = input(node.id, "image"), from = i && !i.own && by[i.source]
    if (!from || from.type != "app" || from.mod || obj(from.data.cache).enabled === true) return false
    let takers = 0
    for (const t in ins) for (const j of ins[t]) if (!j.own && j.source == from.id) takers++
    return takers == 1
  }
  // A color or a gradient asked for its picture by one image node, opaque by
  // what the scene says: painted where it is shown, with no picture of it.
  const opaque = (node) => {
    const from = by[input(node.id, "image").source], c = from.config
    const names = { "render/color": ["color"], "render/gradient": ["startColor", "endColor"] }[from.key]
    return names && !input(from.id, "inputImage") && c.inputImage == null &&
      names.every((k) => !input(from.id, k) && /^(#([0-9a-f]{3}|[0-9a-f]{6})|rgb\([^)]*\))$/i.test(c[k] ?? "#000")) && drawOf(from, false)
  }

  // What a node that draws does in its room. `alone`: whether it is the only one of the render.
  const drawOf = (node, alone) => {
    const { key, config, id } = node
    need(key)
    const i = input(id, "image")
    if (key == "render/image") {
      const under = {}
      for (const k of ["offsetX", "offsetY"]) if (+config[k]) under[k] = +config[k]
      if (config.blendMode && config.blendMode != "normal") under.blend = config.blendMode
      // (Under an offset or a blend mode it is placed here, not by its fetch: asked for at the room's size.)
      const a = config.inputImage == null ? asks(node, 1, Object.keys(under).length + inputs(id, "image", "inputImage", "placement").length > 0) : 0
      const make = i ? made(i, id) : () => null
      const rest = fed(node, {}, inputs(id, "image", "inputImage")), own = passing(node)
      const paint = own && !Object.keys(under).length && !inputs(id, "image", "inputImage", "placement").length && opaque(node)
      if (paint) return () => {
        paint()
        jsGraph(8, onto(), S.room)
      }
      return () => {
        const c = rest(), o = { ...under }
        for (const k in c) {
          if (k == "blendMode") o.blend = typed("string", c[k])
          else if (k != "placement") o[k] = typed("integer", c[k])
        }
        image(id, "placement" in c ? typed("string", c.placement) : config.placement || "cover", make, alone && sole, Object.keys(o).length ? o : undefined, a, own)
      }
    }
    if (key == "render/split") {
      const cells = {}, scenes = {}, base = {}
      let other = null, others = false
      for (const k in config) {
        const m = CELL.exec(k), t = config[k], isScene = by[t] && by[t].type == "scene"
        if (m) {
          const at = m[1] - 1 + "," + (m[2] - 1)
          cells[at] = F(t)
          scenes[at] = isScene
        } else if (k == "render_function") {
          other = F(t)
          others = isScene
        } else base[k] = t
      }
      const c = fed(node, base, inputs(id, "inputImage"))
      return () => K.split(c(), cells, other, scenes, others)
    }
    if (key == "render/zoomPan") {
      const a = config.inputImage == null && !input(id, "inputImage") ? asks(node, zoomOf(node), true) : 0
      const { image: _, inputImage: __, ...base } = config
      const c = fed(node, base, inputs(id, "image", "inputImage"))
      const make = i ? made(i, id) : () => null, own = passing(node)
      return () => K.zoomPan(id, c(), make, a, own)
    }
    const c = fed(node, config, inputs(id, key == "render/opacity" ? "image" : "inputImage"))
    const draw = K[{ "render/text": "text", "render/color": "fill", "render/gradient": "gradient", "render/svg": "svg", "render/opacity": "fade" }[key]]
    return () => draw(c(), alone && sole && !S.room && !S.apart)
  }
  const DATA = {
    "data/log": (c) => {
      const x = read(c.inputJson, "j", null)
      if (x != null) line("log", S.at, { message: x }, "log")
      return x
    },
    "data/parseJson": (c) => {
      try {
        return JSON.parse(read(c.text, "s", ""))
      } catch (e) {
        throw new Error("Failed to parse JSON: " + e.message)
      }
    },
    "data/prettyJson": (c) => JSON.stringify(read(c.json, "j", null), null, read(c.prettify, "b", true) ? read(c.ident, "i", 2) : 0),
    // (The parts' own, by name.)
    "data/resizeImage": "resize", "data/rotateImage": "rotate", "data/qr": "qr", "data/rstpSnapshot": "snapshot", "data/downloadUrl": "webText",
    "data/downloadImage": "download", "data/localImage": "localImage", "data/newImage": "newImage", "render/opacity": "opacity",
  }
  // Downloaded text wired only into fields that read bytes as they come
  // (byteIter) is a stream, never a string of the app's.
  const streamed = (id) => {
    let to = 0, all = true
    for (const t in ins) for (const i of ins[t]) if (!i.own && i.source == id) {
      to++
      all = all && !!by[t] && !!by[t].mod && !!obj(by[t].mod.bytes)[i.field]
    }
    return to > 0 && all
  }
  const valueOf = (node) => {
    const { id, key, config, type } = node
    need(key)
    const list = inputs(id)
    if (type == "state") return () => typed(types[key] || "string", S.app.state[key])
    if (type == "code") {
      const { codeArgs, codeOutputs, codeJS, code: text } = node.data
      const out = (codeOutputs || []).find((o) => o && o.name)
      const seen = []
      let head = ""
      for (const name of (codeArgs || []).map((a) => a && a.name).concat(list.map((i) => i.field))) {
        const v = name && ident(name)
        if (!name || HIDDEN.includes(name.toLowerCase()) || seen.includes(v)) continue
        seen.push(v)
        head += "const " + v + "=args[" + JSON.stringify(name) + "];"
      }
      const f = compiled(id, "code", head, typeof codeJS == "string" ? codeJS.replace(/[\s,;]+$/, "").replace(/^\s+/, "") : text || "")
      return behind(node, {}, list, (c) => code(id, out && TYPED.includes(out.type) ? out.type : "", f, c))
    }
    if (type == "dispatch") return flowOf(node)
    if (type == "app") {
      if (node.mod) return behind(node, baseOf(node), list, (c, fit) => runOwn(node, "get", c, fit))
      if (key == "data/newImage") {
        const { renderNext, ...base } = config
        const flow = F(renderNext)
        return behind(node, base, list, (c) => K.newImage(c, flow))
      }
      if (key == "data/downloadUrl" && streamed(id)) {
        const fresh = behind(node, config, list, (c) => K.webStream(id, c))
        return () => K.again(fresh())
      }
      if (key == "render/text" && !input(id, "inputImage")) return behind(node, config, list, (c) => K.textPicture(c))
      const own = passing(node)
      const work = K[DATA[key]] || DATA[key]
      if (work) return behind(node, config, list, (c, fit, again) => work(c, fit, id, again, own))
      if (DRAWS[key]) {
        const t = input(id, "inputImage"), draw = drawOf(node, false)
        return behind(node, {}, [], () => into(t ? made(t, id)() : blank(), draw))
      }
    }
    return refuse(node)
  }
  const refuse = (node) => () => {
    throw new Error(node.type == "app" ? "Unknown app keyword: " + node.key : "A node of the type \"" + node.type + "\" has nothing to run")
  }
  const flowOf = (node) => {
    const { id, key, config, type } = node
    need(key)
    const list = inputs(id)
    if (type == "state" || key == "data/downloadImage" || key == "data/localImage") return () => {}
    if (type == "code" || (type == "app" && DATA[key] && key != "render/opacity")) return V(id)
    const c = fed(node, node.mod ? baseOf(node) : config, list)
    if (type == "dispatch") {
      const kinds = {}
      for (const k of Object.keys(config).concat(list.map((i) => i.field)))
        if (types[k] && types[k] != "json") kinds[k] = { integer: "i", float: "f", boolean: "b" }[types[k]] || "s"
      return () => {
        const p = key == "setSceneState" ? K.sceneState(c(), kinds) : c()
        jsGraph(12, id, key, p)
        return p
      }
    }
    if (type == "scene") {
      const given = fed(node, {}, list)
      // Its scene runs where it stands in the flow, in the room (interpreter.nim runChildScene).
      return () => {
        if (S.ui.some(([r]) => meets(r, S.room))) onto()
        // (The background it leaves around its room is painted first.)
        if (!S.apart) jsGraph(2, here())
        jsGraph(1, id, S.apart ? S.canvas : null, S.room, given(), S.context.loopIndex || 0, S.context.loopKey || ".")
      }
    }
    if (type != "app") return refuse(node)
    if (node.mod) return () => {
      // A built-in app that was retired drew from its flow (`draws`): its get() is stretched over the room.
      const draws = node.mod.draws, v = runOwn(node, draws ? "get" : "run", c(), "")
      if (v != null && (draws || node.mod.config.category == "render")) {
        onto()
        place(pictureOf(v), draws ? "stretch" : "top-left")
      }
    }
    switch (key) {
      case "logic/ifElse": {
        const yes = F(config.thenNode), no = F(config.elseNode)
        return () => {
          const f = read(c().condition, "b", true) ? yes : no
          if (f) f()
        }
      }
      case "logic/breakIfRendering": return () => {
        if (S.rendering) throw new Error("Abording run because scene is rendering")
      }
      case "logic/nextSleepDuration": return () => {
        const seconds = read(c().duration, "f", 0)
        api.setNextSleep(seconds)
        logged("Set sleep duration between renders to " + seconds + " seconds")
      }
      case "logic/setAsState": return () => {
        const g = c(), text = read(g.valueString, "s", ""), json = read(g.valueJson, "j", null), k = read(g.stateKey, "s", "")
        if (text && json != null) return note("Both valueString and valueJson are set. Only one can be set.")
        if (json != null || text) api.setState(k, json ?? text)
        if (read(g.debugLog, "b", false)) line("log", id, { key: k, value: S.app.state[k] ?? null }, "setAsState")
      }
    }
    return DRAWS[key] ? drawOf(node, true) : refuse(node)
  }

  // Where every flow starts, and the nodes that draw in a flow.
  const starts = {}, drawing = {}, seen = {}
  const reach = (id) => {
    const node = by[id]
    if (!node || seen[id]) return
    seen[id] = true
    if (node.type == "scene" || (node.type == "app" && !node.mod && DRAWS[node.key])) drawing[id] = 1
    reach(next[id])
    for (const k in node.type == "app" && !node.mod ? node.config : {})
      if (/^(thenNode|elseNode|render_function.*|renderNext)$/.test(k)) reach(node.config[k])
  }
  for (const id in by) {
    const node = by[id]
    if (node.type != "event") continue
    const want = []
    for (const k in node.config) if (filterOf(node.config[k])) want.push(k, filterOf(node.config[k]))
    if (filterOf(node.data.label) && !want.includes("label")) want.push("label", filterOf(node.data.label))
    ;(starts[node.key] || (starts[node.key] = [])).push([want, F(next[id]), id])
    reach(next[id])
  }
  sole = Object.keys(drawing).length <= 1
  // An event's listeners: each one its filters take, its error a log line; how many ran.
  const all = (event) => {
    const p = S.context.payload, expected = []
    let n = 0
    for (const [want, flow, id] of starts[event] || []) {
      let takes = true
      for (let i = 0; i < want.length; i += 2) {
        const v = p != null && typeof p == "object" ? p[want[i]] : undefined
        takes = takes && v !== undefined && (v !== null && typeof v == "object" ? JSON.stringify(v) : String(v)) === want[i + 1]
        expected.push(want[i] + "=" + want[i + 1])
      }
      if (!takes) continue
      n++
      S.at = id
      try {
        if (flow) flow()
      } catch (e) {
        tell("runEventInterpreted:error", S.at, e, { contextEvent: event })
      }
    }
    if (!n && expected.length) jsGraph(0, { event: "runEvent:noListenerMatched", contextEvent: event, expected })
    return n
  }
  // Wired after the graph: a module is asked what its config.json names.
  const hearing = Object.values(by).filter((n) => n.mod && Array.isArray(n.mod.config.events))
  const enter = (a, c) => {
    S.app = a
    S.context = c
    S.pass++
    Object.assign(S, { fit: "", keeping: false, kept: 0, bounds: null, rendering: 0, deep: 0, gone: null })
  }
  return {
    get(a, c) {
      enter(a, c)
      Object.assign(S, { top: c, room: null, ui: [], canvas: null, apart: false, lone: true })
      S.rendering++
      try {
        all("render")
      } finally {
        S.rendering--
      }
      const ui = S.ui
      S.ui = []
      if (!ui.length) return S.canvas || api.canvas()
      // Beside other pictures a UI is fitted to the panel's colors in its room,
      // once the runtime has drawn it. (One alone is fitted as the scene's picture.)
      if (S.canvas || ui.length > 1 || ui[0][0]) {
        api.canvas()
        jsGraph(6, ui.filter(([, v]) => v.type != "Scene").map(([r]) => r || here()).flat())
      }
      return laid(ui)
    },
    // A node's value, or the flow from it (a test's question).
    value(a, c) {
      enter(a, c)
      S.top = c.hasImage ? c : null
      S.room = null
      S.rendering = c.loopIndex >> 1
      return c.loopIndex & 1 ? F(+c.loopKey)() : V(+c.loopKey)("")
    },
    // The event nodes' flows; how many listeners ran.
    flow(a, c) {
      enter(a, c)
      S.top = c.hasImage ? c : null
      S.room = null
      return all(c.event)
    },
    // The scene's own apps that hear the event by their config.json.
    onEvent(a, c) {
      enter(a, c)
      let takes = false
      for (const node of hearing) {
        const names = node.mod.config.events
        if (!names.includes("*") && !names.includes(c.event)) continue
        S.at = node.id
        try {
          const a = ran[node.id] || appOf(node, baseOf(node))
          start(node, a)
          takes = call(node, "onEvent", a, "") === true || takes
        } catch (e) {
          tell("interpreter:nodeError", node.id, e, { contextEvent: c.event })
        }
      }
      return takes
    },
  }
}
// The app js_graph.nim installs: linked at its first call, when there is a
// scene to name in the log.
K.app = (graph, mods, saved) => {
  if (saved) Object.assign(M, JSON.parse(saved))
  let linked
  const on = () => linked || (linked = link(graph, mods))
  return { get: (a, c) => on().get(a, c), value: (a, c) => on().value(a, c), flow: (a, c) => on().flow(a, c), onEvent: (a, c) => on().onEvent(a, c), init() {}, save }
}
// (A picture of one render is no more: its node makes it again, the same one.)
const save = () => {
  for (const id in M.kept) {
    const k = M.kept[id]
    if (k.pass) {
      k.pass = -1
      k.value = undefined
    }
    if (k.loose) k.loose[0] = -1
  }
  return JSON.stringify(M)
}
return Object.assign(K, { S, M, api, read, isRef, here, sized, scale, box, onto, wrong, note, logged, tell, said, place, drop, bounded, asking, fetching, into, blank, pictureOf, errorPicture, changed, cached })
}
