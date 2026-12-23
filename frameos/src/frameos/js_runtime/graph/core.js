// The graph interpreter: runs a scene's nodes and edges (docs/graph-interpreter.md).
//
// A scene of nodes is a scene that is one app, and this is the app: what its
// get() draws is what the nodes say. Nothing is written or compiled of the
// graph: `link` makes a function a node, each when it is first asked for, over
// the same `frameos` calls any app has. The scene's own apps are its modules
// (js_graph.nim loads them), its code nodes functions compiled one by one.
//
// A global script whose value is a function: `(scaled) => K`. Read as text by
// js_graph.nim (compactJs: no template literal, a comment is a whole line; and
// `var`, not `const` or `let`, but where a loop's closures or a name used twice
// need one: QuickJS checks every use of those two, and the checks were 4.8 KB
// of bytecode),
// in the firmware as bytecode. The other files here are its parts, read only
// for a scene that has a node of theirs: `(K, S) => functions`, put in K.
"use strict";
(scaled) => {
var api = frameos
// What a run is at. `room` is where the node now running draws, [x, y, width,
// height] in the app's pixels, null for the whole canvas: a split's cell is a
// room. `canvas` is the picture drawn into: the canvas of the render once a
// node took it, or a picture of the app's own (`apart`). A UI an app returned
// waits in `ui`, a [room, element] each: it is what the render returns, laid
// over the canvas, so its handlers live. `at` is the node that runs: what it
// throws leaves it there, so the log names the node that failed.
var S = {
  app: null, context: null, top: null, room: null, canvas: null, ui: [], scenes: [], apart: false,
  lone: true, placed: 0, fit: "", keeping: false, kept: 0, bounds: null, pass: 0, rendering: 0, at: 0, short: 0, deep: 0, gone: null, turn: 0, asked: null,
}
var K = {}
var said = (e) => (e && e.message) || String(e)
// A node's name, and the id the scene's JSON gave it (the editor puts an error on it).
var names = {}, sources = {}
var tell = (event, id, e, more) =>
  jsGraph(0, { event, nodeId: id, sourceNodeId: sources[id], error: said(e), stacktrace: (e && e.stack) || "", ...more })
// A node's own lines in the log, under its number and name as an app's are.
var line = (kind, id, more, tail) => jsGraph(0, { event: kind + ":" + id + (names[id] ? ":" + names[id] : "") + (tail ? ":" + tail : ""), nodeId: id, sourceNodeId: sources[id], ...more })
var words = (a) => a.map((x) => (typeof x == "string" ? x : x instanceof Error ? said(x) : JSON.stringify(x))).join(" ")
var note = (message) => line("error", S.at, { error: message })
var logged = (message) => line("log", S.at, { message })

// ---- values

// A value as a field of this type holds it (values.nim valueFromJsonByType).
var typed = (type, v) => {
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
var TYPED = ["integer", "float", "boolean", "string", "text", "select", "json", "color"]
var ZERO = { integer: 0, float: 0, boolean: false, string: "", text: "", select: "", color: "#000000" }
// A field of a built-in app, in its kind (s string, b boolean, j JSON, f a
// number, i an integer), its default when nothing is set.
var read = (x, t, d) => {
  if (x == null) return d
  if (t == "s") return String(x)
  if (t == "b") return typeof x == "string" ? /^(true|1|yes|y)$/i.test(x) : !!x
  if (t == "j") return x
  var n = +x
  return x === "" || n != n ? d : t == "f" ? n : Math.trunc(n)
}
var obj = (v) => (v != null && typeof v == "object" && !Array.isArray(v) ? v : {})
// A snippet of the scene's own (an edge's, a cache's): its value, or nothing when it throws.
var inline = (f, id) => {
  try {
    return f(S.app.state, {}, S.context)
  } catch (e) {
    tell("interpreter:jsError", id, e)
    return null
  }
}

// ---- drawing

var scale = () => (scaled ? S.app.frame.scale || 1 : 1)
var isRef = (v) => v != null && v.__frameosType == "imageRef"
var isUi = (v) => typeof v.type == "string" && v.type != "svg" && v.props != null
var here = () => S.room || (S.top ? [0, 0, S.top.imageWidth, S.top.imageHeight] : [0, 0, S.app.frame.width, S.app.frame.height])
// The room in the panel's pixels.
var sized = () => {
  var s = scale(), [, , w, h] = here()
  return [Math.round(w * s), Math.round(h * s)]
}
var box = () => ({ box: S.room || undefined })
var el = (className, children) => ({ type: "div", props: { className, children } })
var meets = (a, b) => !a || !b || (a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3])
// The canvas, for a node that draws in its room now. A UI that waits there is
// drawn first (and takes no presses any more).
var onto = () => {
  var c = S.canvas || api.canvas()
  if (!c) throw new Error("This render has no canvas to draw into")
  S.canvas = c
  S.ui = S.ui.filter(([r, v]) => !meets(r, S.room) || v.type == "Scene" || void api.draw(c, v, { box: r || undefined, autoFit: !S.apart }))
  return c
}
// An error in words where the node's picture would be (utils/image.nim renderErrorInto).
var wrong = (message, fitted) => jsGraph(4, onto(), message, S.room, !!fitted && !S.apart)
// A picture an app made, in the room: a UI waits, SVG is drawn.
var put = (v, sole) => {
  if (sole || isUi(v)) return S.ui.push([S.room, v])
  if (!api.draw(onto(), typeof v.svg == "string" ? v.svg : v, { box: S.room || undefined, autoFit: !S.apart }))
    wrong("The SVG could not be drawn", true)
}
var at = (name, n) => (n < 0 ? "-" : "") + name + "-[" + Math.abs(n) + "px]"
// What waited, as the render's picture: one over the whole canvas as it is,
// others a UI of boxes over the canvas.
var laid = (all) =>
  all.length == 1 && !all[0][0] ? all[0][1]
    : el("relative w-full h-full", all.map(([r, v]) =>
      el((r ? "absolute " + at("left", r[0]) + " " + at("top", r[1]) + " w-[" + r[2] + "px] h-[" + r[3] + "px]" : "absolute inset-0") +
          " overflow-hidden flex",
        v.type == "Scene" ? v : { ...v, props: { ...v.props, className: "w-full h-full " + (v.props.className || "") } })))
// A picture of the app's own for what `flow` draws: the canvas while it runs, its whole the room.
var into = (p, flow) => {
  if (!isRef(p)) throw new Error("No picture to draw into")
  var s = scale(), was = { ...S }, w = p.width / s, h = p.height / s
  S.canvas = p
  S.room = [0, 0, w, h]
  S.ui = []
  S.apart = true
  S.context = { __proto__: S.context, imageWidth: w, imageHeight: h, targetWidth: w, targetHeight: h, round: false, cornerRadius: 0 }
  try {
    flow()
    S.room = null
    onto()
  } finally {
    for (var k of ["canvas", "room", "context", "ui", "apart"]) S[k] = was[k]
  }
  return p
}
// The size asked, held to what a decoded picture may have here: beside a
// 13.3" canvas on 8 MB there is no room for a second one.
var bounded = (w, h) => jsGraph(7, w, h)
// A clear picture as large as the room.
var blank = () => {
  var [width, height] = bounded(...sized())
  return api.picture({ width, height })
}
// A picture that has been drawn from for the last time, let go before the next is made.
var drop = (v, own) => own && isRef(v) && jsGraph(10, v)
// What a node made, as a picture to hand on.
var pictureOf = (v) => {
  if (v == null) throw new Error("No image provided.")
  if (isRef(v)) return v
  if (v.words != null) {
    var p = blank()
    jsGraph(4, p, v.words)
    return p
  }
  if (v.type != "svg" && typeof v.svg != "string" && !isUi(v)) return jsGraph(3, v, ...bounded(...sized()))
  var [width, height] = bounded(...(v.width > 0 && v.height > 0 ? [v.width, v.height] : sized()))
  return into(api.picture({ width, height }), () => put(v))
}
// A picture turned or made clearer. `own`: it is nobody else's, and is changed
// where it is, or let go once it is copied. A copy there is no room for is of
// the picture made smaller, which the node that shows it stretches.
var changed = (v, own, how) => {
  var { opacity, rotate } = how, half = Math.abs(rotate) == 180
  var within = (p) => (rotate ? half && jsGraph(9, p) : opacity === undefined || api.fade(p, { opacity }))
  if (own && within(v)) return v
  var [width, height] = jsGraph(7, v.width, v.height, rotate && !half ? 1 : 0)
  var from = v
  if (width != v.width || height != v.height) {
    from = api.placeImage(api.picture({ width, height }), v, { fit: "stretch", blend: "overwrite", autoFit: false })
    drop(v, own)
    if (within(from)) return from
    own = true
  }
  var made = api.copyImage(from, how)
  drop(from, own && made)
  return made
}
// A node's error as its picture: its words, painted where they are shown. A
// picture of them as large as the room is made only for a node that works on
// one: beside a 13.3" canvas there is no room for it.
var errorPicture = (words) => ({ words })
// Render Image's draw, the app's own (frameos.placeImage with a fit).
var place = (v, fit, o) => api.placeImage(S.apart ? S.canvas : null, v, { fit, ...o, box: S.room || undefined })
// The size a photo node is asked for its picture at by the node that shows it
// through the ones between (`asks` in link): [width, height (0: the room's),
// turned, times, the photo node]. One already asked of that node stands.
var asking = (a) => {
  if (S.bounds && S.bounds[2] === a[4]) return S.bounds
  var [W, H] = sized()
  var w = a[0] || W, h = a[1] || H
  if (a[2]) [w, h] = [h, w]
  return a[3] > 1 ? [Math.ceil(w * a[3]), Math.ceil(h * a[3]), a[4]] : [w, h, a[4]]
}
// Render Image: its picture, placed in the room. Alone in a render it is the
// scene's picture as it comes; beside others a photo is decoded into its box
// of the canvas. What made the picture failing is an error in its place.
// `own`: the picture is nobody else's.
var image = (id, fit, make, sole, o, a, own) => {
  var v
  var was = S.lone, before = S.bounds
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
  var drawing = v.type == "svg" || typeof v.svg == "string" || isUi(v)
  if (!isRef(v) && (o || !(sole || drawing))) v = pictureOf(v)
  if (!isRef(v)) return put(v, sole)
  if (sole) {
    // Stretched is what the scene does with its app's picture; one of the
    // canvas's size was fitted where it was made.
    var [W, H] = sized()
    if (o || !(fit == "stretch" || !W || !H || (v.width == W && v.height == H))) {
      var r = place(v, fit, o)
      if (r) drop(v, own)
      v = r || v
    }
    S.canvas = v
    return
  }
  // In its box already when the fetch that made it was given one (fetching).
  if (v.id !== S.placed) {
    onto()
    var r = place(v, fit, o)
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
var refOf = (r) => r && (r.image || (r.id ? r : null))
var keepFor = (call, what, o, w, h, more) => {
  // (`spare`: never in the place of one kept for another node, and with room left beside it.)
  // One that comes whole is kept once it is there, while the frame affords it.
  var asked = { ...o, ...more, spare: true, width: w, height: h }, whole = !!asked.whole
  asked.keep = !whole
  var r = call(what, asked), p = refOf(r)
  S.kept = p && (!whole || api.keepImage(p)) ? p.id : -1
  return p || (r && r.error && r.error.indexOf("no room") != 0) ? r : undefined
}
var keeps = (o) => S.keeping && !S.kept && !(o && (o.keep || o.fit || o.box || o.whole || o.colors))
var keptAs = (call, what, o, w, h) => {
  if (S.fit != "contain" && S.fit != "stretch") return keepFor(call, what, o, w, h, S.fit == "cover" ? { fit: "cover" } : { whole: true })
  // (Only beside room for as much again: else it is decoded into the canvas, at every render.)
  var [bw, bh] = jsGraph(7, w, h, 1)
  if (bw != w || bh != h) return
  var into = api.picture({ width: w, height: h })
  var r = call(what, { ...o, fit: S.fit, into }), p = refOf(r)
  if (p) S.kept = api.keepImage(p) ? p.id : -1
  return r
}
// A photo fetched for a node's cache, so that it is the same one at every
// render the cache holds, memory for it or not: asked for again where a
// redirect led the first time, an address that gives another photo every time
// gave this one there. (Not with headers of the app's: they were for the
// address it asked.) And where it was first when that has gone.
// `S.turn`: 1 while a cache's value is made, 2 while it is made again.
// `after`: the options for that one, when the first fetch had the canvas it was
// offered once.
var bring = (call, what, o, id, after) => {
  if (!S.turn || call !== api.fetchImage || (o && o.headers)) return call(what, o)
  if (S.turn == 1) delete M.from[id]
  var from = M.from[id], at = from && from[0] === what ? from[1] : what
  o = { ...o, redirect: true }
  var r = call(at, o)
  if (at !== what && !refOf(r)) r = call(what, { ...o, ...after })
  if (r && r.url) M.from[id] = [what, r.url]
  return r
}
// A fetch an app of the graph makes, placed as the image node it feeds says:
// alone in a render under that fit, beside others in the box of the canvas
// (or of the picture drawn into) that is its node's room. One no image node
// asked for is decoded apart: the canvas is taken first, or the fetch would
// decode into it.
var fetching = (call, what, o, id) => {
  var own = o && (o.keep || o.fit || o.box || o.whole)
  if (S.bounds && S.bounds[2] === id && !own) {
    api.canvas()
    var [width, height] = S.bounds, asked = { ...o, whole: true, width, height }
    const r = keeps(o) ? keepFor(call, what, asked, width, height) : undefined
    return r !== undefined ? r : bring(call, what, asked, id)
  }
  if (!S.fit || (o && o.keep)) {
    if (o && o.keep) return call(what, o)
    api.canvas()
    return bring(call, what, o, id)
  }
  if (keeps(o)) {
    const r = keptAs(call, what, o, ...sized())
    if (r !== undefined) return r
  }
  if (S.lone && !S.apart) return bring(call, what, S.fit == "stretch" || (o && o.fit) ? o : { ...o, fit: S.fit }, id, { fit: (o && o.fit) || S.fit, box: here() })
  onto()
  var [x, y, w, h] = here(), b = o && o.box
  var placed = { ...o, fit: (o && o.fit) || S.fit, box: b ? [x + b[0], y + b[1], b[2], b[3]] : [x, y, w, h] }
  if (S.apart) placed.into = S.canvas
  const r = bring(call, what, placed, id), p = refOf(r)
  // (What is not decoded into a picture of the app's own comes back as it is, for its image node to place.)
  if (p && (!S.apart || p.id === S.canvas.id)) {
    S.placed = p.id
    if (S.apart) jsGraph(8, p, placed.box)
  }
  return r
}
// The pictures an app asked for in this call of its get() (`S.asked`), for
// `replay`: none to go by once it painted over one.
var fetched = (name, what, o, id) => {
  var r = fetching(api[name], what, o, id), p = refOf(r)
  if (p && S.asked) S.asked.push([p.id, name, what, o])
  return r
}
var painting = {}
;["draw", "text", "clear", "fade", "placeImage"].forEach((k) => {
  painting[k] = (...a) => {
    S.asked = null
    return api[k](...a)
  }
})
// `frameos` as one node's app sees it: what it fetches is its node's, what it
// remembers its own. (js_graph.nim puts the call before the app's files.)
globalThis.__frameosFor = (id) => ({
  __proto__: api,
  ...painting,
  fetchImage: (url, o) => fetched("fetchImage", url, o, id),
  loadAssetImage: (path, o) => fetched("loadAssetImage", path, o, id),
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
var M = { kept: {}, turns: {}, streams: {}, from: {}, photos: {} }
// The key of a node's inputs: a picture among them by its size alone, a
// stream by its id. So a feed fetched again is read again, the same bytes or
// not: what is made of it goes by the clock too (the events from now on).
var keyOf = (inputs) => JSON.stringify(inputs, (name, v) => (isRef(v) ? [v.width, v.height] : v))
// A node's value while its seconds, its expression and its inputs say it is
// still good. A picture is kept by the runtime for as long: a photo as it was
// fetched (above), any other as it is (frameos.keepImage). `own`: the picture
// of whoever took it, a room of a size under cover and one for every other
// taker. One that could not be kept is good for the render it was made in
// (`pass`); one a fetch put in its node's room (`placed`) is no picture to
// keep. A cache still good while its picture is gone has the node make the
// same value again (`again`). `whole`: a value made of inputs that failed is
// this render's alone. Data (no picture) that cannot be made anew, for its node
// threw or what feeds it could not be had, stays what it was (`last`), and is
// asked for again at the next render: a calendar without a network shows the
// events it knows, not an empty month. Not where its inputs were made and are
// others now: the old value answers another question. `short`: S.short before
// its inputs. What was kept of a failure all the same (`k.short`) goes on
// counting as one.
var cached = (id, seconds, expr, key, make, c, all, fit, whole, short = S.short) => {
  var k = M.kept[id]
  var now = Date.now()
  var good = k && (expr === undefined || k.expr === expr) && (key === undefined || k.key === key) &&
    (seconds == null || now <= k.at + seconds * 1000)
  var room = S.room
  var taker = fit != "cover" || (S.bounds && S.bounds[2] === id) ? "whole" : fit + "/" + (room ? room[2] + "x" + room[3] : "")
  var release = () => {
    for (var t in k.own) api.releaseImage(k.own[t])
  }
  if (k) {
    if (k.loose && k.loose[0] != S.pass) {
      api.releaseImage({ id: k.loose[1] })
      k.loose = 0
    }
    if (!good) release()
    else if (k.own[taker] && api.hasImage(k.own[taker])) return k.own[taker]
    if (good && (k.pass ? k.pass == S.pass : !k.held)) {
      if (k.short) S.short++
      return k.value
    }
  }
  // (A picture has its own rules, and a stream is closed before the next is fetched.)
  var last = k && !good && !k.short && (expr === undefined || k.expr === expr) && k.value != null && !k.value.__frameosType ? k : null
  var stays = () => {
    S.short = short
    S.gone = null
    M.kept[id] = last
    line("log", id, { message: "No new value: keeping the one from " + new Date(last.at).toISOString() })
    return last.value
  }
  if (last && S.short != short) return stays()
  if (last && last.key !== key) last = null
  var again = !!good
  if (!again) k = M.kept[id] = { at: now, expr, key, own: {}, loose: 0, plain: !!k && k.plain }
  var was = [S.keeping, S.kept, S.turn]
  S.turn = again ? 2 : 1
  S.keeping = !k.plain
  S.kept = 0
  var value, mine, made = false
  try {
    if (all) c = all()
    if (!last || S.short == short) value = make(c, fit, again)
    made = S.short == short || !(whole || last)
  } catch (e) {
    // (No room for the new one beside the old: the old one goes, or it would be so for good.)
    if (!last || /memory/i.test(said(e))) throw e
    tell("interpreter:nodeError", S.at, e)
    S.at = id
  } finally {
    mine = S.kept
    ;[S.keeping, S.kept, S.turn] = was
    // A node that threw is asked again at the next render, and what it kept before goes.
    if (!made) {
      release()
      if (mine > 0) api.releaseImage({ id: mine })
      delete M.kept[id]
    }
  }
  if (!made) return last ? stays() : value
  var ref = isRef(value)
  k.held = ref && value.id === mine
  if (!k.held && mine) {
    k.plain = true
    if (mine > 0) k.loose = [S.pass, mine]
  }
  if (!k.held && mine != -1 && ref && value.id !== S.placed && api.keepImage(value)) k.held = true
  if (k.held) k.own[taker] = value
  k.value = value
  k.short = S.short != short
  k.pass = ref && !k.held ? (value.id === S.placed ? -1 : S.pass) : 0
  return value
}

// ---- the scene's own apps

var ran = {}
var missing = {}
// The app object a module is called with: its node's. Its state and frame are
// read where they are asked for, as the scene's own are.
var appOf = (node, config) =>
  (ran[node.id] = {
    nodeId: node.id, nodeName: String(node.data.name || node.key), category: String(node.mod.config.category || ""), config,
    get state() { return S.app.state }, get frame() { return S.app.frame }, log: (...a) => line("log", node.id, { message: words(a) }), logError: (...a) => line("error", node.id, { error: words(a) }),
  })
// One of a module's functions, when it has it: one without the function its
// node calls does nothing and says so once. `fit`: how the image node it feeds
// places its picture.
var call = (node, name, a, fit) => {
  var { module, error, scaled: own } = node.mod
  if (error) throw new Error(error)
  var m = (module && module.default) || module
  if (typeof m[name] != "function") {
    if (name != "init" && !missing[node.id + name]) {
      missing[node.id + name] = 1
      note("This app has no " + name + "(), which its node in the scene calls.")
    }
    return undefined
  }
  var was = S.fit
  S.fit = fit || ""
  var c = S.context
  if (scaled && !own && S.top && scale() != 1) {
    // A .ts app beside a .tsx one: its room and the glass's corners in the panel's pixels.
    var [w, h] = sized()
    c = { __proto__: c, imageWidth: w, imageHeight: h, targetWidth: w, targetHeight: h, cornerRadius: Math.round((c.cornerRadius || 0) * scale()) }
  }
  try {
    return m[name](a, fit ? { __proto__: c, targetFit: fit } : c)
  } finally {
    S.fit = was
  }
}
// Its init(), before the first call of the node: an async one goes on between renders.
var start = (node, a) => {
  node.started = true
  var fail = (e) => tell("interpreter:nodeError", node.id, "init() failed: " + said(e))
  try {
    var r = call(node, "init", a)
    if (r && typeof r.then == "function") r.then(undefined, fail)
  } catch (e) {
    fail(e)
  }
}
// The value of a node's app for a cache that still holds and has no picture:
// the photo it answered with is fetched again and the app does not run, or an
// app that picks at random shows another photo under the words of the last.
// Only when that photo, as it was fetched, was all it answered (M.photos).
var replay = (id, fit) => {
  var [name, what, o] = M.photos[id], was = S.fit
  S.fit = fit || ""
  try {
    return refOf(fetching(api[name], what, o, id))
  } finally {
    S.fit = was
  }
}
// A node's own app run. (What stands between a render and the app's own code is
// kept short: a board's render task has 27 KB of stack for all of it, and a
// scene may be in a split in a layout.)
var runOwn = (node, name, config, fit) => {
  var a = appOf(node, config)
  if (!node.started) start(node, a)
  return call(node, name, a, fit)
}

// ---- the graph

var CELL = /^render_functions\[(\d+)\]\[(\d+)\]$/
var DRAWS = { "render/image": 1, "render/split": 1, "render/text": 1, "render/color": 1, "render/gradient": 1, "render/svg": 1, "render/opacity": 1, "render/zoomPan": 1 }
// The clock of the scene's own code, in seconds. (format and parseTs are a
// part, read for a scene whose code names one: time.js.)
globalThis.now = () => Date.now() / 1000
// These would shadow what a code node is handed.
var HIDDEN = ["state", "args", "context", "console", "getargor", "parsets", "format", "now"]
var ident = (name) => name.replace(/[^A-Za-z0-9_$]/g, "_").replace(/^[^A-Za-z_$]/, "__") || "_"
var filterOf = (v) => (v == null ? (v === null ? "null" : "") : typeof v == "object" ? JSON.stringify(v) : String(v).trim())
// A code node's value in its output's type, the type's zero when it throws.
var code = (id, type, f, args) => {
  var gone = S.gone
  S.gone = null
  if (!f) return ZERO[type] ?? null
  try {
    var v = f(S.app.state, args, S.context)
    return typed(type, v === undefined ? null : v)
  } catch (e) {
    // (What it was missing is more often why than its own line is.)
    tell("interpreter:jsError", id, e, gone && { error: said(e) + " (defaulted inputs: " + gone.join("; ") + ")" })
    return ZERO[type] ?? null
  }
}
// Which part has a node's work (js_graph.nim GraphFiles), and the parts that
// are read: each once, by the first node that needs it.
var PART = {
  "render/text": 1, "render/color": 1, "render/gradient": 1, "render/svg": 1, "render/opacity": 1, "render/split": 1,
  "data/newImage": 2, "data/resizeImage": 2, "data/rotateImage": 2, "data/qr": 2, "data/rstpSnapshot": 2, "data/downloadUrl": 2, setSceneState: 2,
  "data/downloadImage": 3, "data/localImage": 3, "render/zoomPan": 4, "format()": 5,
}
var need = (key) => {
  var n = PART[key]
  if (n && !PART[n]) {
    Object.assign(K, jsGraph(13, n)(K, S))
    PART[n] = 1
  }
}
var link = (graph, mods) => {
  var by = {}, next = {}, ins = {}, types = {}
  // Text of the scene's as a function, compiled alone: one that does not
  // compile is its node's log line, and the rest of the scene runs.
  var compiled = (id, name, head, text) => {
    try {
      // (format and parseTs are a part of their own: time.js.)
      if (text.includes("format") || text.includes("parseTs")) need("format()")
      return jsGraph(5, name + ":" + id, "(state,args,context)=>{" + head + "return(" + text + "\n)}")
    } catch (e) {
      tell("interpreter:jsCompileError", id, e, { sourceKind: name })
    }
  }
  var [nodes, edges, fields] = graph
  for (var i = 0; i < fields.length; i += 2) types[fields[i]] = fields[i + 1] || "string"
  for (var i = 0; i < nodes.length; i += 3) {
    var id = nodes[i], type = nodes[i + 1], data = obj(nodes[i + 2]), mod = mods[id]
    delete data.sources // (modules by now)
    if (mod) for (var f of obj(mod.config).fields || []) if (obj(obj(f).capabilities).byteIter) mod.bytes = { ...mod.bytes, [f.name]: 1 }
    names[id] = data.name || (mod ? data.keyword : "")
    sources[id] = data.__frameosSourceNodeId
    by[id] = { id, type, key: String(data.keyword || ""), data, config: { ...obj(data.config) }, mod }
  }
  for (var i = 0; i < edges.length; i += 4) {
    var source = edges[i], target = edges[i + 1], from = edges[i + 2], to = edges[i + 3]
    if (from == "next" && to == "prev") next[source] = target
    else if (/^(fieldInput|codeField)\//.test(to)) {
      var own = from.startsWith("code/")
      if (own || (by[source] && (from == "fieldOutput" || from == "stateOutput")))
        (ins[target] || (ins[target] = [])).push({ field: to.split("/")[1], source, own, f: own && by[target] ? compiled(target, "inline", "", from.slice(5)) : null })
    } else if (from.startsWith("field/") && to == "prev" && by[source]) by[source].config[from.slice(6)] = target
  }
  // Wired inputs first, then those written on an edge.
  for (var id in ins) ins[id] = ins[id].filter((i) => !i.own).concat(ins[id].filter((i) => i.own))
  var inputs = (id, ...without) => (ins[id] || []).filter((i) => !without.includes(i.field))
  var input = (id, field) => inputs(id).filter((i) => i.field == field).pop()

  // A node's value, and the flow from a node: each node's work made when first
  // asked for. A node asked for its value while it works on it feeds itself,
  // and a flow that comes back to a node it is running stops there.
  var V = (id) => (fit) => {
    var was = S.at, node = by[id]
    S.at = id
    if (S.deep > 64) throw new Error("Node " + id + " is nested deeper than 64 levels of producers; refusing to resolve it")
    // (Stamped with the run: an out-of-memory abort skips every `finally`.)
    if (node.working === S.pass) throw new Error("Node " + id + " depends on itself: its input is produced by a node that is still resolving it")
    node.working = S.pass
    S.deep++
    var v
    try {
      v = (node.value || (node.value = valueOf(node)))(fit)
    } finally {
      node.working = 0
      S.deep--
    }
    S.at = was
    return v
  }
  // The scenes that wait to be drawn, drawn now: before a node whose room is
  // over one of theirs, and before a UI is handed on.
  var settle = (all) => {
    if (!all && !S.scenes.some((r) => meets(r, S.room))) return
    S.scenes = []
    jsGraph(14)
  }
  var F = (id) => id === undefined || id === null || id === "" || id === 0 ? null : () => {
    var was = S.at, ran = []
    try {
      for (var at = id; at !== undefined; at = next[at]) {
        var node = by[at]
        if (!node || node.busy === S.pass) {
          jsGraph(0, node ? { event: "interpreter:graph:cycle", atNodeId: at } : { event: "interpreter:nodeNotFound", nodeId: at })
          break
        }
        S.at = at
        node.busy = S.pass
        ran.push(node)
        if (S.scenes.length && node.type != "scene") settle()
        ;(node.flow || (node.flow = flowOf(node)))()
      }
    } finally {
      for (var node of ran) node.busy = 0
    }
    S.at = was
  }
  var made = (i, id) => (i.own ? () => (i.f ? inline(i.f, id) : null) : V(i.source))
  // A node's config under its inputs, worked out when it is asked. An input
  // that could not be made is a log line: its field stays as the node set it,
  // a picture's is the error in words, a code node's argument its type's zero.
  var fed = (node, base, list) => {
    if (!list.length) return () => base
    var isCode = node.type == "code"
    var makes = list.map((i) => [i, isCode && i.own ? () => i.f(S.app.state, {}, S.context) : made(i, node.id)])
    var zeros = {}
    for (var a of isCode ? node.data.codeArgs || [] : []) if (a && a.name) zeros[a.name] = a.type == "image" ? null : ZERO[a.type] ?? []
    return () => {
      var c = { ...base }, gone = []
      for (var [i, make] of makes) {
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
  var stated = (node, field, d) => (input(node.id, field) ? null : String(node.config[field] ?? d))
  // The largest zoom a view states, at least 1; 0 when one is wired or no number.
  var zoomOf = (node) => {
    var k = 1
    for (var [key, d] of [["zoomStart", "1.0"], ["zoomEnd", "1.4"]]) {
      var v = stated(node, key, d)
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
  var asks = (node, times, direct) => {
    var size = [0, 0], turned = 0
    for (var hop = 0; times && hop < 9; hop++) {
      var i = input(node.id, "image")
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
        var quarters = +(stated(node, "rotationDegree", "0") ?? NaN) / 90
        if (quarters % 1 != 0) return 0
        if (quarters % 2 != 0) turned ^= 1
      } else if (node.key == "render/zoomPan") times *= zoomOf(node)
      else if (node.key == "render/opacity") continue
      else return 0
    }
    return 0
  }
  // A node's value behind its cache.
  var behind = (node, base, list, make) => {
    var c = obj(node.data.cache), all = fed(node, base, list), id = node.id
    if (c.enabled !== true) return (fit) => make(all(), fit)
    var d = c.duration
    var seconds = c.durationEnabled === true ? (d == null || d === "" || isNaN(+d) ? 60 : +d) : null
    var text = c.expressionEnabled === true ? String(c.expression || "").trim() : ""
    var f = text && compiled(id, "cache", "", text)
    if (text && !f) return (fit) => make(all(), fit)
    var expr = () => (f ? JSON.stringify(inline(f, id)) : undefined)
    var whole = node.type == "code"
    if (c.inputEnabled !== true || !list.length)
      return (fit) => cached(id, seconds, expr(), undefined, make, null, all, fit, whole)
    return (fit) => {
      var short = S.short, c = all()
      return cached(id, seconds, expr(), keyOf(list.map((i) => c[i.field])), make, c, null, fit, whole, short)
    }
  }
  // A module's config: its config.json's defaults under what the node set, each in its field's type.
  var configOf = (node) => {
    var values = {}, kinds = {}
    for (var f of obj(node.mod.config).fields || []) {
      if (!obj(f).name || f.name in kinds) continue
      kinds[f.name] = f.type || ""
      if ("value" in f) values[f.name] = f.value
    }
    Object.assign(values, node.config)
    for (var k in values) if (kinds[k]) values[k] = typed(kinds[k], values[k])
    // An empty field with a `settingsKey` is that service key, asked for at each read:
    // of a group its own app asks for, as the runtime's list is every app's together.
    var own = obj(node.mod.config)
    for (let f of own.fields || []) {
      if (!obj(f).settingsKey || (values[f.name] ?? "") !== "") continue
      const at = String(f.settingsKey).split(".")
      if (!(own.settings || []).includes(at[0])) continue
      Object.defineProperty(values, f.name, { enumerable: true, configurable: true, get: () => api.getSetting(at) ?? "" })
    }
    return values
  }
  var baseOf = (node) => node.base || (node.base = configOf(node))
  var sole = true
  // Whether a node's picture is its one consumer's to change and let go: made
  // for it alone, and kept by no cache.
  var passing = (node) => {
    var i = input(node.id, "image"), from = i && !i.own && by[i.source]
    if (!from || from.type != "app" || from.mod || obj(from.data.cache).enabled === true) return false
    var takers = 0
    for (var t in ins) for (var j of ins[t]) if (!j.own && j.source == from.id) takers++
    return takers == 1
  }
  // A color or a gradient asked for its picture by one image node, opaque by
  // what the scene says: painted where it is shown, with no picture of it.
  var opaque = (node) => {
    var from = by[input(node.id, "image").source], c = from.config
    var names = { "render/color": ["color"], "render/gradient": ["startColor", "endColor"] }[from.key]
    return names && !input(from.id, "inputImage") && c.inputImage == null &&
      names.every((k) => !input(from.id, k) && /^(#([0-9a-f]{3}|[0-9a-f]{6})|rgb\([^)]*\))$/i.test(c[k] ?? "#000")) && drawOf(from, false)
  }

  // What a node that draws does in its room. `alone`: whether it is the only one of the render.
  var drawOf = (node, alone) => {
    var { key, config, id } = node
    need(key)
    var i = input(id, "image")
    if (key == "render/image") {
      var under = {}
      for (var k of ["offsetX", "offsetY"]) if (+config[k]) under[k] = +config[k]
      if (config.blendMode && config.blendMode != "normal") under.blend = config.blendMode
      // (Under an offset or a blend mode it is placed here, not by its fetch: asked for at the room's size.)
      const a = config.inputImage == null ? asks(node, 1, Object.keys(under).length + inputs(id, "image", "inputImage", "placement").length > 0) : 0
      const make = i ? made(i, id) : () => null
      const rest = fed(node, {}, inputs(id, "image", "inputImage")), own = passing(node)
      var paint = own && !Object.keys(under).length && !inputs(id, "image", "inputImage", "placement").length && opaque(node)
      if (paint) return () => {
        paint()
        jsGraph(8, onto(), S.room)
      }
      return () => {
        var c = rest(), o = { ...under }
        for (var k in c) {
          if (k == "blendMode") o.blend = typed("string", c[k])
          else if (k != "placement") o[k] = typed("integer", c[k])
        }
        image(id, "placement" in c ? typed("string", c.placement) : config.placement || "cover", make, alone && sole, Object.keys(o).length ? o : undefined, a, own)
      }
    }
    if (key == "render/split") {
      var cells = {}, scenes = {}, base = {}
      var other = null, others = false
      for (var k in config) {
        var m = CELL.exec(k), t = config[k], isScene = by[t] && by[t].type == "scene"
        if (m) {
          var at = m[1] - 1 + "," + (m[2] - 1)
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
      var { image: _, inputImage: __, ...base } = config
      const c = fed(node, base, inputs(id, "image", "inputImage"))
      const make = i ? made(i, id) : () => null, own = passing(node)
      return () => K.zoomPan(id, c(), make, a, own)
    }
    const c = fed(node, config, inputs(id, key == "render/opacity" ? "image" : "inputImage"))
    var draw = K[{ "render/text": "text", "render/color": "fill", "render/gradient": "gradient", "render/svg": "svg", "render/opacity": "fade" }[key]]
    return () => draw(c(), alone && sole && !S.room && !S.apart)
  }
  var DATA = {
    "data/log": (c) => {
      var x = read(c.inputJson, "j", null)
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
  var streamed = (id) => {
    var to = 0, all = true
    for (var t in ins) for (var i of ins[t]) if (!i.own && i.source == id) {
      to++
      all = all && !!by[t] && !!by[t].mod && !!obj(by[t].mod.bytes)[i.field]
    }
    return to > 0 && all
  }
  var valueOf = (node) => {
    var { id, key, config, type } = node
    need(key)
    var list = inputs(id)
    if (type == "state") return () => typed(types[key] || "string", S.app.state[key])
    if (type == "code") {
      var { codeArgs, codeOutputs, codeJS, code: text } = node.data
      var out = (codeOutputs || []).find((o) => o && o.name)
      var seen = []
      var head = ""
      for (var name of (codeArgs || []).map((a) => a && a.name).concat(list.map((i) => i.field))) {
        var v = name && ident(name)
        if (!name || HIDDEN.includes(name.toLowerCase()) || seen.includes(v)) continue
        seen.push(v)
        head += "const " + v + "=args[" + JSON.stringify(name) + "];"
      }
      var f = compiled(id, "code", head, typeof codeJS == "string" ? codeJS.replace(/[\s,;]+$/, "").replace(/^\s+/, "") : text || "")
      return behind(node, {}, list, (c) => {
        var v = code(id, out && TYPED.includes(out.type) ? out.type : "", f, c)
        // "Log output" on the node: what it gave, each time it is worked out.
        if (node.data.logOutput) jsGraph(0, { event: "codeNode:output", nodeId: id, value: isRef(v) ? "<image " + v.width + "x" + v.height + ">" : v ?? null })
        return v
      })
    }
    if (type == "dispatch") return flowOf(node)
    if (type == "app") {
      if (node.mod) return behind(node, baseOf(node), list, (c, fit) => {
        var turn = S.turn, v = turn == 2 && M.photos[id] && replay(id, fit)
        if (v) return v
        if (!turn) return runOwn(node, "get", c, fit)
        delete M.photos[id]
        S.turn = 1
        S.asked = []
        v = runOwn(node, "get", c, fit)
        var all = isRef(v) && S.asked ? S.asked.filter((a) => a[0] === v.id) : []
        S.turn = turn
        S.asked = null
        if (all.length == 1) {
          var [, name, what, o] = all[0]
          M.photos[id] = [name, what, o && { ...o, saveAsset: undefined, exif: undefined }]
        }
        return v
      })
      if (key == "data/newImage") {
        var { renderNext, ...base } = config
        var flow = F(renderNext)
        return behind(node, base, list, (c) => K.newImage(c, flow))
      }
      if (key == "data/downloadUrl" && streamed(id)) {
        var fresh = behind(node, config, list, (c) => K.webStream(id, c))
        return () => K.again(fresh())
      }
      if (key == "render/text" && !input(id, "inputImage")) return behind(node, config, list, (c) => K.textPicture(c))
      var own = passing(node)
      var work = K[DATA[key]] || DATA[key]
      if (work) return behind(node, config, list, (c, fit, again) => work(c, fit, id, again, own))
      if (DRAWS[key]) {
        var t = input(id, "inputImage"), draw = drawOf(node, false)
        return behind(node, {}, [], () => into(t ? made(t, id)() : blank(), draw))
      }
    }
    return refuse(node)
  }
  var refuse = (node) => () => {
    throw new Error(node.type == "app" ? "Unknown app keyword: " + node.key : "A node of the type \"" + node.type + "\" has nothing to run")
  }
  var flowOf = (node) => {
    var { id, key, config, type } = node
    need(key)
    var list = inputs(id)
    if (type == "state" || key == "data/downloadImage" || key == "data/localImage") return () => {}
    if (type == "code" || (type == "app" && DATA[key] && key != "render/opacity")) return V(id)
    var c = fed(node, node.mod ? baseOf(node) : config, list)
    if (type == "dispatch") {
      var kinds = {}
      for (var k of Object.keys(config).concat(list.map((i) => i.field)))
        if (types[k] && types[k] != "json") kinds[k] = { integer: "i", float: "f", boolean: "b" }[types[k]] || "s"
      return () => {
        var p = key == "setSceneState" ? K.sceneState(c(), kinds) : c()
        jsGraph(12, id, key, p)
        return p
      }
    }
    if (type == "scene") {
      var given = fed(node, {}, list)
      // Its scene runs where it stands in the flow, in the room (interpreter.nim runChildScene).
      return () => {
        if (S.ui.some(([r]) => meets(r, S.room))) onto()
        // (The background it leaves around its room is painted first. In a
        // render of the canvas the scene is drawn once get() is back, with none
        // of this left on the stack: `settle`.)
        if (!S.apart) {
          jsGraph(2, here())
          S.scenes.push(S.room)
        }
        jsGraph(1, id, S.apart ? S.canvas : null, S.room, given(), S.context.loopIndex || 0, S.context.loopKey || ".")
      }
    }
    if (type != "app") return refuse(node)
    if (node.mod) return () => {
      // A built-in app that was retired drew from its flow (`draws`): its get() is stretched over the room.
      var draws = node.mod.draws, v = runOwn(node, draws ? "get" : "run", c(), "")
      if (v != null && (draws || node.mod.config.category == "render")) {
        onto()
        place(pictureOf(v), draws ? "stretch" : "top-left")
      }
    }
    switch (key) {
      case "logic/ifElse": {
        var yes = F(config.thenNode), no = F(config.elseNode)
        return () => {
          var f = read(c().condition, "b", true) ? yes : no
          if (f) f()
        }
      }
      case "logic/breakIfRendering": return () => {
        if (S.rendering) throw new Error("Abording run because scene is rendering")
      }
      case "logic/nextSleepDuration": return () => {
        var seconds = read(c().duration, "f", 0)
        api.setNextSleep(seconds)
        logged("Set sleep duration between renders to " + seconds + " seconds")
      }
      case "logic/setAsState": return () => {
        var g = c(), text = read(g.valueString, "s", ""), json = read(g.valueJson, "j", null), k = read(g.stateKey, "s", "")
        if (text && json != null) return note("Both valueString and valueJson are set. Only one can be set.")
        if (json != null || text) api.setState(k, json ?? text)
        if (read(g.debugLog, "b", false)) line("log", id, { key: k, value: S.app.state[k] ?? null }, "setAsState")
      }
    }
    return DRAWS[key] ? drawOf(node, true) : refuse(node)
  }

  // Where every flow starts, and the nodes that draw in a flow.
  var starts = {}, drawing = {}, seen = {}
  var reach = (id) => {
    var node = by[id]
    if (!node || seen[id]) return
    seen[id] = true
    if (node.type == "scene" || (node.type == "app" && !node.mod && DRAWS[node.key])) drawing[id] = 1
    reach(next[id])
    for (var k in node.type == "app" && !node.mod ? node.config : {})
      if (/^(thenNode|elseNode|render_function.*|renderNext)$/.test(k)) reach(node.config[k])
  }
  for (var id in by) {
    var node = by[id]
    if (node.type != "event") continue
    var want = []
    for (var k in node.config) if (filterOf(node.config[k])) want.push(k, filterOf(node.config[k]))
    if (filterOf(node.data.label) && !want.includes("label")) want.push("label", filterOf(node.data.label))
    ;(starts[node.key] || (starts[node.key] = [])).push([want, F(next[id]), id])
    reach(next[id])
  }
  sole = Object.keys(drawing).length <= 1
  // An event's listeners: each one its filters take, its error a log line; how many ran.
  var all = (event) => {
    var p = S.context.payload, expected = []
    var n = 0
    for (var [want, flow, id] of starts[event] || []) {
      var takes = true
      for (var i = 0; i < want.length; i += 2) {
        var v = p != null && typeof p == "object" ? p[want[i]] : undefined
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
  var hearing = Object.values(by).filter((n) => n.mod && Array.isArray(n.mod.config.events))
  var enter = (a, c) => {
    S.app = a
    S.context = c
    S.pass++
    Object.assign(S, { fit: "", keeping: false, kept: 0, bounds: null, rendering: 0, deep: 0, gone: null, turn: 0, asked: null })
  }
  return {
    get(a, c) {
      enter(a, c)
      Object.assign(S, { top: c, room: null, ui: [], scenes: [], canvas: null, apart: false, lone: true })
      S.rendering++
      try {
        all("render")
      } finally {
        S.rendering--
      }
      var ui = S.ui
      if (ui.length && S.scenes.length) settle(true)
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
      var takes = false
      for (var node of hearing) {
        var names = node.mod.config.events
        if (!names.includes("*") && !names.includes(c.event)) continue
        S.at = node.id
        try {
          const a = ran[node.id] || appOf(node, baseOf(node))
          if (!node.started) start(node, a)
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
  var linked
  var on = () => linked || (linked = link(graph, mods))
  // (Its own functions once it is linked: one less on the stack under every render.)
  var app = {
    get: (a, c) => on().get(a, c), value: (a, c) => on().value(a, c), flow: (a, c) => on().flow(a, c), onEvent: (a, c) => on().onEvent(a, c),
    init: () => void Object.assign(app, on()), save,
  }
  return app
}
// Whether a value holds a component, as an app that keeps a tree leaves it
// in an element: a function, which text has no word for.
var component = (v) => {
  if (Array.isArray(v)) return v.some(component)
  return v !== null && typeof v == "object" && typeof v.props == "object" && (typeof v.type == "function" || component(v.props.children))
}
// (A picture of one render is no more, nor a value with a component in it:
// its node makes it again, the same one.)
var save = () => {
  for (var id in M.kept) {
    var k = M.kept[id]
    if (k.pass || component(k.value)) {
      k.pass = -1
      k.value = undefined
    }
    if (k.loose) k.loose[0] = -1
  }
  return JSON.stringify(M)
}
return Object.assign(K, { S, M, api, read, isRef, here, sized, scale, box, onto, wrong, note, logged, tell, said, place, drop, bounded, asking, fetching, into, blank, pictureOf, errorPicture, changed, cached })
}
