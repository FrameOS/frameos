#!/usr/bin/env python3
"""Writes docs/graph-to-app-fixtures.json (docs/graph-to-app.md): small graphs,
each with the events it is sent, and graphs that are refused.

The JSON is what the two runners replay (test_graph_to_app.nim, the cloud's
graph-to-app-fixtures.test.ts); this only writes it, because a case's apps
are JavaScript and read better here than as strings in JSON. Add a case
here, run it, and commit both:

    python3 frameos/tools/generate_graph_to_app_fixtures.py
"""
import json
import os
import shutil
import subprocess
import sys

def cfg(name, fields=None, events=None, output="image"):
    c = {"name": name, "category": "data", "version": "1.0.0", "fields": fields or [],
         "output": [{"name": "value", "type": output}]}
    if events: c["events"] = events
    return json.dumps(c)

BAR = """export function get(app, context) {
  const W = context.imageWidth
  const H = context.imageHeight
  const n = Number(app.config.width) || 0
  return frameos.svg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
      `<rect width="${W}" height="${H}" fill="${app.config.back}"/>` +
      `<rect x="0" y="4" width="${n}" height="${H - 8}" fill="${app.config.color}"/></svg>`
  )
}
"""
BAR_FIELDS = [{"name": "width", "type": "integer", "value": "10"},
              {"name": "color", "type": "color", "value": "#ffcc00"},
              {"name": "back", "type": "color", "value": "#102030"}]
bar = {"sources": {"app.ts": BAR, "config.json": cfg("Bar", BAR_FIELDS)}}

COUNTING = """let made = 0
export function get(app, context) {
  made += 1
  const W = context.imageWidth
  const H = context.imageHeight
  return frameos.svg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
      `<rect width="${W}" height="${H}" fill="#000000"/><rect width="${made * 10}" height="${H}" fill="#00ff00"/></svg>`
  )
}
"""
counting = {"sources": {"app.ts": COUNTING, "config.json": cfg("Counting")}}

TALLY = """export function get(app) {
  const n = (frameos.recall('n') || 0) + 1
  frameos.remember('n', n)
  return n * Number(app.config.step)
}
"""
tally = {"sources": {"app.ts": TALLY, "config.json": cfg("Tally", [{"name": "step", "type": "integer", "value": "1"}], output="integer")}}

HEARS = """export function get(app, context) {
  const W = context.imageWidth
  const H = context.imageHeight
  return frameos.svg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
      `<rect width="${W}" height="${H}" fill="${app.state.lastKey === 'b' ? '#ff0000' : '#0000ff'}"/></svg>`
  )
}
export function onEvent(app, context) {
  frameos.setState('lastKey', context.payload.key)
}
"""
hears = {"sources": {"app.ts": HEARS, "config.json": cfg("Hears", events=["keyDown"])}}

# What it heard last, as a color: "*" takes a key, and motion only by its name.
HEARS_ALL = """export function get(app, context) {
  const W = context.imageWidth
  const H = context.imageHeight
  const fill = { pointerMove: '#ff0000', keyDown: '#00ff00', mouseMove: '#ffff00' }[app.state.last] || '#0000ff'
  return frameos.svg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
      `<rect width="${W}" height="${H}" fill="${fill}"/></svg>`
  )
}
export function onEvent(app, context) {
  frameos.setState('last', context.event)
  frameos.setState('count', (app.state.count || 0) + 1)
}
"""
hears_all = {"sources": {"app.ts": HEARS_ALL, "config.json": cfg("Hears all", events=["*", "pointerMove"])}}
deaf = {"sources": {"app.ts": HEARS.split("export function onEvent")[0], "config.json": cfg("Deaf", events=["keyDown"])}}

PHOTO = """export function get(app) {
  return frameos.fetchImage(app.config.url).image
}
"""
photo = {"sources": {"app.ts": PHOTO, "config.json": cfg("Photo", [{"name": "url", "type": "string", "value": "https://photos.test/one.jpg"}])}}

def png_data_url():
    """The test's photo as a PNG: 100x100, red over green over blue, a third each."""
    import zlib, struct, base64
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xffffffff)
    rows = b""
    for y in range(100):
        color = (230, 20, 20) if y < 33 else (20, 200, 20) if y < 67 else (20, 20, 230)
        rows += b"\x00" + bytes(color) * 100
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 100, 100, 8, 2, 0, 0, 0)) + \
        chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b"")
    return "data:image/png;base64," + base64.b64encode(png).decode()

BAND = """export function get() {
  return (
    <div className="w-full h-full flex flex-col justify-end">
      <div className="h-[20px] bg-white" />
    </div>
  )
}
"""
band = {"sources": {"app.tsx": BAND, "config.json": cfg("Band")}}

TAPS = """let taps = 0
export function get() {
  return (
    <div className={`w-full h-full ${taps % 2 ? 'bg-green-500' : 'bg-red-500'}`}
      onClick={() => { taps += 1; frameos.setState('taps', taps) }} />
  )
}
"""
taps = {"sources": {"app.tsx": TAPS, "config.json": cfg("Taps")}}

LINES = """export function get(app, context) {
  const W = context.imageWidth
  const H = context.imageHeight
  const reader = frameos.openLines(app.config.feed, { only: ['item'] })
  let items = 0
  while (frameos.nextLine(reader) !== null) items += 1
  frameos.setState('items', items)
  return frameos.svg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
      `<rect width="${W}" height="${H}" fill="#000000"/><rect width="${items * 10}" height="${H}" fill="#00aaff"/></svg>`
  )
}
"""
lines = {"sources": {"app.ts": LINES, "config.json": cfg("Lines", [
    {"name": "feed", "type": "string", "value": "", "capabilities": {"byteIter": {}}}])}}

def node(id, type, keyword=None, **data):
    d = dict(data)
    if keyword is not None: d["keyword"] = keyword
    return {"id": id, "type": type, "data": d}
def app(id, keyword, config=None, **data): return node(id, "app", keyword, config=config or {}, **data)
def state(id, name): return node(id, "state", name)
def code(id, js, args=(), out="string", **data):
    return node(id, "code", None, code="", codeJS=js, codeArgs=[{"name": a, "type": t} for a, t in args],
                codeOutputs=[{"name": "value", "type": out}], **data)
def flow(a, b): return {"id": f"{a}>{b}", "source": a, "sourceHandle": "next", "target": b, "targetHandle": "prev"}
def wire(a, b, field): return {"id": f"{a}>{b}.{field}", "source": a, "sourceHandle": "fieldOutput", "target": b, "targetHandle": f"fieldInput/{field}"}
def arg(a, b, name): return {"id": f"{a}>{b}:{name}", "source": a, "sourceHandle": "fieldOutput", "target": b, "targetHandle": f"codeField/{name}", "type": "codeNodeEdge"}
def branch(a, b, which): return {"id": f"{a}?{b}", "source": a, "sourceHandle": f"field/{which}", "target": b, "targetHandle": "prev"}
def inline(js, b, field): return {"id": f"{js}>{b}.{field}", "source": b, "sourceHandle": f"code/{js}", "target": b, "targetHandle": f"fieldInput/{field}"}
def field(name, type, value, **more): return {"name": name, "label": name, "type": type, "value": value, **more}
def scene(id, name, fields, apps, nodes, edges, background="#000000"):
    return {"id": f"tests/graph-to-app/{id}", "name": name,
            "settings": {"execution": "interpreted", "refreshInterval": 3600, "backgroundColor": background},
            "fields": fields, "apps": apps, "nodes": nodes, "edges": edges}
RENDER = node("render", "event", "render")
def image(id="image", placement="stretch"): return app(id, "render/image", {"placement": placement})

# A case runs as a host and again as a board with a color e-paper panel (the
# automatic fit on, memory for two pictures of the canvas, a device's decodes:
# test_graph_to_app.nim asBoard). `board` names why one is not held to its
# pixels there: what docs/graph-to-app.md "What differs" says of the fit.
UI_UNFITTED = "a UI that waits is drawn after the app's painting, with no fit; the graph's image node fitted it"
written = []
def case(name, s, steps=None, frame=(64, 48), **more):
    written.append({"name": name, "frame": {"width": frame[0], "height": frame[1]}, **more, "scene": s,
                    "steps": steps or [{"event": "render"}]})

case("a state field and a code node into an app's fields",
     scene("fields", "Fields", [field("count", "integer", "7"), field("tint", "color", "#33aa55")], {"bar": bar},
           [RENDER, image(), app("bar", "bar", {"back": "#202020"}, name="The bar"), state("count", "count"), state("tint", "tint"),
            code("double", "n * 2 + (state.count > 5 ? 1 : 0)", [("n", "integer")], "integer")],
           [flow("render", "image"), wire("bar", "image", "image"), arg("count", "double", "n"),
            wire("double", "bar", "width"), wire("tint", "bar", "color")]))

# The editor has saved some code nodes with a comma or a semicolon after their JavaScript: no expression once it
# is a function's body, so they go, as the runtime that ran graphs took them off (the store's Haiku of the hour).
case("a code node saved with a comma and a semicolon after its JavaScript",
     scene("codeTail", "Tail", [field("count", "integer", "7")], {"bar": bar},
           [RENDER, image(), app("bar", "bar", {"back": "#202020"}), state("count", "count"),
            code("double", "  n * 2 ,\n ; ", [("n", "integer")], "integer")],
           [flow("render", "image"), wire("bar", "image", "image"), arg("count", "double", "n"), wire("double", "bar", "width")]))

case("a snippet written on an edge",
     scene("inline", "Inline", [field("count", "integer", "9")], {"bar": bar},
           [RENDER, image(), app("bar", "bar")],
           [flow("render", "image"), wire("bar", "image", "image"), inline("state.count * 3", "bar", "width")]))

case("a branch that sets state before the picture",
     scene("branch", "Branch", [field("count", "integer", "3"), field("size", "string", ""), field("wide", "integer", "0")], {"bar": bar},
           [RENDER, app("if", "logic/ifElse"), code("many", "state.count > 2", out="boolean"),
            app("big", "logic/setAsState", {"stateKey": "size", "valueString": "big"}),
            app("small", "logic/setAsState", {"stateKey": "size", "valueString": "small"}),
            app("wide", "logic/setAsState", {"stateKey": "wide"}), code("width", "state.size === 'big' ? 40 : 12", out="integer"),
            image(), app("bar", "bar"), state("w", "wide"), app("sleep", "logic/nextSleepDuration", {"duration": "42"})],
           [flow("render", "if"), wire("many", "if", "condition"), branch("if", "big", "thenNode"), branch("if", "small", "elseNode"),
            flow("if", "wide"), wire("width", "wide", "valueJson"), flow("wide", "image"), wire("bar", "image", "image"),
            wire("w", "bar", "width"), flow("image", "sleep")]),
     steps=[{"event": "render"}, {"event": "setSceneState", "payload": {"state": {"count": 1}}}, {"event": "render"}])

case("a key with a filter, a state write and a render asked for",
     scene("button", "Button", [field("number", "integer", "2")], {"bar": bar},
           [RENDER, image(), app("bar", "bar"), code("ten", "state.number * 10", out="integer"),
            node("next", "event", "button", config={"role": "next", "action": "press"}),
            node("prev", "event", "button", config={"role": "prev"}),
            app("guard", "logic/breakIfRendering"),
            app("up", "logic/setAsState", {"stateKey": "number"}), code("more", "state.number + 1", out="integer"),
            app("down", "logic/setAsState", {"stateKey": "number", "valueJson": 0, "debugLog": True}),
            node("again", "dispatch", "render", config={})],
           [flow("render", "image"), wire("bar", "image", "image"), wire("ten", "bar", "width"),
            flow("next", "guard"), flow("guard", "up"), wire("more", "up", "valueJson"), flow("up", "again"),
            flow("prev", "down")]),
     steps=[{"event": "render"},
            {"event": "button", "payload": {"role": "next", "action": "press"}},
            {"event": "button", "payload": {"role": "next", "action": "press"}},
            {"event": "button", "payload": {"role": "next", "action": "hold"}},
            {"event": "render"},
            {"event": "button", "payload": {"role": "prev", "action": "press"}},
            {"event": "render"}])

case("JSON parsed, read by code and written back out",
     scene("json", "JSON", [field("text", "text", "{\"wide\": 31, \"deep\": {\"a\": [1, 2]}}"), field("pretty", "text", "")], {"bar": bar},
           [RENDER, app("parse", "data/parseJson"), state("text", "text"), code("wide", "j.wide", [("j", "json")], "integer"),
            app("pretty", "data/prettyJson", {"ident": "1"}), app("log", "data/log"),
            app("keep", "logic/setAsState", {"stateKey": "pretty"}), image(), app("bar", "bar")],
           [wire("text", "parse", "text"), arg("parse", "wide", "j"), wire("wide", "bar", "width"),
            wire("parse", "log", "inputJson"), wire("log", "pretty", "json"), wire("pretty", "keep", "valueString"),
            flow("render", "keep"), flow("keep", "image"), wire("bar", "image", "image")]))

case("a node's cache holds what it made",
     scene("cache", "Cache", [field("count", "integer", "1")], {"counting": counting},
           [RENDER, image(), app("counting", "counting", cache={"enabled": True, "durationEnabled": True, "duration": "3600"})],
           [flow("render", "image"), wire("counting", "image", "image")]),
     steps=[{"event": "render"}, {"event": "render"}, {"event": "render"}])

case("a cache that keys on its inputs makes again when they change",
     scene("cacheInputs", "Cache inputs", [field("count", "integer", "1")], {"bar": bar},
           [RENDER, image(), app("bar", "bar", cache={"enabled": True, "inputEnabled": True}), state("count", "count"),
            code("ten", "n * 10", [("n", "integer")], "integer", cache={"enabled": True, "expressionEnabled": True, "expression": "state.count"})],
           [flow("render", "image"), wire("bar", "image", "image"), arg("count", "ten", "n"), wire("ten", "bar", "width")]),
     steps=[{"event": "render"}, {"event": "render"}, {"event": "setSceneState", "payload": {"state": {"count": 4}}}, {"event": "render"}])

case("two nodes of one app remember apart",
     scene("tally", "Tally", [], {"bar": bar, "tally": tally},
           [RENDER, image(), app("bar", "bar"), app("ones", "tally", {"step": "1"}), app("tens", "tally", {"step": "10"}),
            code("sum", "a + b", [("a", "integer"), ("b", "integer")], "integer")],
           [flow("render", "image"), wire("bar", "image", "image"), arg("ones", "sum", "a"), arg("tens", "sum", "b"),
            wire("sum", "bar", "width")]),
     steps=[{"event": "render"}, {"event": "render"}])

# What an app says of `frameos` declares nothing: a comment's "as
# frameos.remember keeps it", an import inside a comment, a type's `declare`.
# The module is given the graph's `frameos` like any other that remembers.
TALLY_SAYS = """// Counted as frameos.remember keeps it, read as frameos.recall reads it.
/* import * as frameos from 'nowhere' */
declare const frameos: any
""" + TALLY
tally_says = {"sources": {"app.ts": TALLY_SAYS, "config.json": cfg("Tally", [{"name": "step", "type": "integer", "value": "1"}], output="integer")}}
case("an app whose comments name frameos remembers as any other",
     scene("says", "Says", [], {"bar": bar, "tally": tally_says},
           [RENDER, image(), app("bar", "bar"), app("ones", "tally", {"step": "3"}), app("tens", "tally", {"step": "10"}),
            code("sum", "a + b", [("a", "integer"), ("b", "integer")], "integer")],
           [flow("render", "image"), wire("bar", "image", "image"), arg("ones", "sum", "a"), arg("tens", "sum", "b"),
            wire("sum", "bar", "width")]),
     steps=[{"event": "render"}, {"event": "render"}])

# What an app sets in the scene's state it reads back in the same call, as
# `app.state` of a scene that is one app does.
READS_BACK = """export function get(app, context) {
  frameos.setState('n', (Number(app.state.n) || 0) + 7)
  frameos.setState('readBack', app.state.n)
  return frameos.svg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${context.imageWidth}" height="${context.imageHeight}">` +
      `<rect width="${app.state.n}" height="${context.imageHeight}" fill="#00ff00"/></svg>`
  )
}
"""
case("an app reads back in the same call what it set in the state",
     scene("readsBack", "Reads back", [], {"readsBack": {"sources": {"app.ts": READS_BACK, "config.json": cfg("Reads back")}}},
           [RENDER, image(), app("reads", "readsBack")],
           [flow("render", "image"), wire("reads", "image", "image")]),
     steps=[{"event": "render"}, {"event": "render"}])

# An event node with nothing after it listens all the same: the scene hears
# the event (the dispatcher hands it input only under the names it listens
# for), and nothing runs.
case("an event node with nothing after it still listens",
     scene("listens", "Listens", [field("typed", "string", "")], {},
           [RENDER, node("pressed", "event", "button"), node("typing", "event", "keyDown"),
            app("typed", "logic/setAsState", {"stateKey": "typed", "valueString": "a key"}),
            app("ground", "render/color", {"color": "#0000ff"})],
           [flow("render", "ground"), flow("typing", "typed")]),
     steps=[{"event": "render"}, {"event": "button", "payload": {"label": "A", "role": "next", "action": "press"}},
            {"event": "keyDown", "payload": {"key": "Tab"}}, {"event": "render"}])

# A dispatch node's setSceneState: what it sets is the scene's state, each
# key in its field's kind, and `render` is the one key that is not state.
case("a dispatch node sets the scene's state, each key in its field's kind",
     scene("turns", "Turns", [field("page", "integer", "1", access="public", persist="memory"),
                               field("title", "string", "", access="public", persist="memory"),
                               field("shown", "boolean", "false", access="public", persist="memory")], {},
           [RENDER, node("pressed", "event", "button"),
            node("turn", "dispatch", "setSceneState", config={"page": "3", "title": 7, "shown": "yes", "render": "true"}),
            app("ground", "render/color", {"color": "#0000ff"})],
           [flow("render", "ground"), flow("pressed", "turn")]),
     steps=[{"event": "render"}, {"event": "button", "payload": {"label": "A"}}, {"event": "render"}])

case("an app that listens hears its events",
     scene("hears", "Hears", [field("lastKey", "string", "")], {"hears": hears},
           [RENDER, image(), app("hears", "hears")],
           [flow("render", "image"), wire("hears", "image", "image")]),
     steps=[{"event": "render"}, {"event": "keyDown", "payload": {"key": "b"}}, {"event": "render"}])

case("an app that hears everything, and motion by its name",
     scene("hearsAll", "Hears all", [field("last", "string", ""), field("count", "integer", "0")], {"hearsAll": hears_all},
           [RENDER, image(), app("hears", "hearsAll")],
           [flow("render", "image"), wire("hears", "image", "image")]),
     # "*" is not motion and not an old name (docs/events.md): the first is heard by its name, the second not at all.
     steps=[{"event": "render"}, {"event": "pointerMove", "payload": {"x": 3, "y": 4}}, {"event": "render"},
            {"event": "keyDown", "payload": {"key": "b"}}, {"event": "render"},
            {"event": "mouseMove", "payload": {"x": 3, "y": 4}}, {"event": "render"}])

case("an app that lists events and has no onEvent says so",
     scene("deaf", "Deaf", [field("lastKey", "string", "")], {"deaf": deaf},
           [RENDER, image(), app("deaf", "deaf")],
           [flow("render", "image"), wire("deaf", "image", "image")]),
     fails=True,
     steps=[{"event": "render"}, {"event": "keyDown", "payload": {"key": "b"}}, {"event": "render"}])

for placement in ["cover", "contain", "center", "stretch"]:
    case(f"a photo placed by its image node: {placement}",
         scene(f"photo-{placement}", "Photo", [], {"photo": photo},
               # Centered, a picture is decoded apart at the canvas's bounds: a data URL, which needs no network.
               [RENDER, image(placement=placement), app("photo", "photo", {"url": png_data_url()} if placement == "center" else {})],
               [flow("render", "image"), wire("photo", "image", "image")], background="#101010"),
         frame=(200, 120), photo=True)

case("a photo placed by a field, and a caption drawn over it",
     scene("caption", "Caption", [field("placement", "select", "contain", options=["cover", "contain"]), field("show", "boolean", "true")],
           {"photo": photo, "band": band},
           [RENDER, image("picture"), app("photo", "photo"), state("placement", "placement"),
            app("if", "logic/ifElse"), state("show", "show"), image("over"), app("band", "band")],
           [flow("render", "picture"), wire("photo", "picture", "image"), wire("placement", "picture", "placement"),
            flow("picture", "if"), wire("show", "if", "condition"), branch("if", "over", "thenNode"), wire("band", "over", "image")],
           background="#101010"),
     frame=(200, 120), photo=True, board=UI_UNFITTED,
     steps=[{"event": "render"}, {"event": "setSceneState", "payload": {"state": {"placement": "cover", "show": False}}}, {"event": "render"}])

FRAMED = """export function get(app) {
  const photo = frameos.fetchImage(app.config.url)
  return (
    <div className="relative bg-black">
      <img className="absolute inset-0 w-full h-full object-cover" src={photo} />
      <div className="absolute inset-x-0 bottom-0 h-[20px] bg-white" />
    </div>
  )
}
"""
framed = {"sources": {"app.tsx": FRAMED, "config.json": cfg("Framed", [{"name": "url", "type": "string", "value": "https://photos.test/one.jpg"}])}}
case("a photo an app draws inside a UI of its own",
     scene("framed", "Framed", [], {"framed": framed},
           [RENDER, image("image"), app("framed", "framed")],
           [flow("render", "image"), wire("framed", "image", "image")]),
     frame=(200, 120), photo=True)

PAGE = """export function get(app) {
  return (
    <div className="w-full h-full bg-blue-500 flex flex-col">
      <div className="h-[10px] bg-red-500" />
    </div>
  )
}
"""
page = {"sources": {"app.tsx": PAGE, "config.json": cfg("Page")}}
case("a UI, and a second one drawn over it",
     scene("layers", "Layers", [], {"page": page, "band": band},
           [RENDER, image("under"), app("page", "page"), image("over"), app("band", "band")],
           [flow("render", "under"), wire("page", "under", "image"), flow("under", "over"), wire("band", "over", "image")]),
     frame=(200, 120), board=UI_UNFITTED)

FAILS = """export function get() {
  throw new Error('no key yet')
}
"""
fails = {"sources": {"app.ts": FAILS, "config.json": cfg("Fails")}}
case("a picture that could not be made leaves the rest of the flow running",
     scene("failed", "Failed", [field("after", "string", "")], {"fails": fails, "band": band},
           [RENDER, image("under"), app("fails", "fails"), image("over"), app("band", "band"),
            app("mark", "logic/setAsState", {"stateKey": "after", "valueString": "ran"})],
           [flow("render", "under"), wire("fails", "under", "image"), flow("under", "over"), wire("band", "over", "image"),
            flow("over", "mark")]),
     frame=(200, 120), fails=True, pixels=False)

case("a scene that draws nothing keeps its background",
     scene("nothing", "Nothing", [], {}, [RENDER], [], background="#224466"))

# ---------------------------------------------------------------- the built-in apps that draw

def cell(a, b, row, column):
    return {"id": f"{a}[{row}][{column}]>{b}", "source": a, "sourceHandle": f"field/render_functions[{row}][{column}]",
            "target": b, "targetHandle": "prev"}
def rest(a, b): return {"id": f"{a}[]>{b}", "source": a, "sourceHandle": "field/render_function", "target": b, "targetHandle": "prev"}
def text(id, text=None, **config): return app(id, "render/text", {**({} if text is None else {"text": text}), **config})
def fill(id, color): return app(id, "render/color", {"color": color})
STAR = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><defs><linearGradient id="a" gradientUnits="userSpaceOnUse" x1="10" y1="0" x2="90" y2="0"><stop offset="0" stop-color="#ff0000"/>'
        '<stop offset="1" stop-color="#0000ff"/></linearGradient></defs><rect x="10" y="10" width="80" height="30" fill="url(#a)"/>'
        '<circle cx="50" cy="25" r="12" fill="#ffffff"/></svg>')

case("a split: rows, columns, a gap, a margin and ratios, and what comes after it",
     scene("split", "Split", [field("after", "string", "")], {"bar": bar},
           [RENDER, app("split", "render/split", {"rows": "2", "columns": "2", "gap": "4", "margin": "6 8",
                                                  "width_ratios": "1 2", "height_ratios": "2 1"}),
            fill("red", "#ff0000"), app("fade", "render/gradient", {"startColor": "#102030", "endColor": "#f0e0d0", "angle": "30"}),
            image("image"), app("bar", "bar", {"width": "20"}), fill("blue", "#0000ff"),
            app("mark", "logic/setAsState", {"stateKey": "after", "valueString": "ran"})],
           [flow("render", "split"), cell("split", "red", 1, 1), cell("split", "fade", 1, 2), cell("split", "image", 2, 1),
            wire("bar", "image", "image"), rest("split", "blue"), flow("split", "mark")]),
     frame=(200, 120))

case("a split's one flow for every cell, told which by the loop index",
     scene("loop", "Loop", [], {"bar": bar},
           [RENDER, app("split", "render/split", {"columns": "3", "gap": "2"}), image("image"), app("bar", "bar"),
            code("wide", "context.loopIndex * 20 + 5", out="integer")],
           [flow("render", "split"), rest("split", "image"), wire("bar", "image", "image"), wire("wide", "bar", "width")]),
     frame=(200, 120))

case("a gradient, and SVG markup drawn over it",
     scene("svg", "SVG", [], {},
           [RENDER, app("fade", "render/gradient", {}), app("star", "render/svg", {"svg": STAR})],
           [flow("render", "fade"), flow("fade", "star")]),
     frame=(200, 120))

case("the same SVG in two cells keeps its names apart",
     scene("svgs", "SVGs", [], {},
           [RENDER, app("split", "render/split", {"rows": "2"}), app("star", "render/svg", {"svg": STAR})],
           [flow("render", "split"), rest("split", "star")]),
     frame=(200, 120))

case("a photo in a cell, between a color and a gradient",
     scene("photoCell", "Photo cell", [], {"photo": photo},
           [RENDER, app("split", "render/split", {"columns": "3", "gap": "4"}), fill("red", "#ff0000"),
            image("image", "contain"), app("photo", "photo"), app("fade", "render/gradient", {})],
           [flow("render", "split"), cell("split", "red", 1, 1), cell("split", "image", 1, 2), wire("photo", "image", "image"),
            cell("split", "fade", 1, 3)], background="#101010"),
     frame=(200, 120), photo=True)

case("a UI app in one cell and an SVG app in the other",
     scene("mixed", "Mixed", [], {"bar": bar, "band": band},
           [RENDER, app("split", "render/split", {"columns": "2"}), image("left"), app("band", "band"),
            image("right"), app("bar", "bar", {"width": "30"})],
           [flow("render", "split"), cell("split", "left", 1, 1), wire("band", "left", "image"),
            cell("split", "right", 1, 2), wire("bar", "right", "image")]),
     frame=(200, 120), board=UI_UNFITTED)

case("text drawn by the built-in Text app",
     scene("text", "Text", [], {}, [RENDER, text("text", "Hello")], [flow("render", "text")]),
     frame=(200, 120))

case("text from a state field, at a corner, with a line around it",
     scene("corner", "Corner", [field("name", "string", "Ada")], {},
           [RENDER, fill("back", "#204060"), text("text", position="left", vAlign="bottom", fontSize="20", fontColor="#ffee00",
                                                  borderColor="#000000", borderWidth="3", padding="6"),
            code("hello", "'Hello ' + state.name")],
           [flow("render", "back"), flow("back", "text"), wire("hello", "text", "text")]),
     frame=(200, 120),
     steps=[{"event": "render"}, {"event": "setSceneState", "payload": {"state": {"name": "Grace"}}}, {"event": "render"}])

case("text too long for its box is made smaller, and its sizes and colors are its carets'",
     scene("fit", "Fit", [], {},
           [RENDER, app("split", "render/split", {"rows": "2"}),
            text("long", "the quick brown fox jumps over the lazy dog " * 6, borderWidth="0"),
            text("rich", "^(28,#ffcc00)Big\n^(12,#00ff00)small and ^(underline)lined^(no-underline) and ^(#ff0000)red",
                 richText="basic-caret", position="left", vAlign="top", borderWidth="0")],
           [flow("render", "split"), cell("split", "long", 1, 1), cell("split", "rich", 2, 1)]),
     frame=(200, 160))

case("text over a photo",
     scene("caption2", "Caption", [], {"photo": photo},
           [RENDER, image("image", "cover"), app("photo", "photo"), text("text", "Sunday", vAlign="bottom", fontSize="24")],
           [flow("render", "image"), wire("photo", "image", "image"), flow("image", "text")], background="#101010"),
     frame=(200, 120), photo=True)

case("a line after one of another size stands as the Text app stood it",
     scene("sizes", "Sizes", [], {},
           [RENDER, text("text", "^(12)small\n^(64)BIG\n^(12)small again", richText="basic-caret", position="left",
                         vAlign="top", borderWidth="0", overflow="visible")],
           [flow("render", "text")]),
     frame=(200, 160))

case("a space at the end of one style and one at the start of the next are one space",
     scene("spaces", "Spaces", [], {},
           [RENDER, text("text", "^(64,#ffff00)This is a great day ^(48,#00ff00) Because of reasons", richText="basic-caret",
                         borderWidth="0", overflow="visible")],
           [flow("render", "text")]),
     frame=(320, 400))

case("an SVG and text in one picture",
     scene("svgText", "SVG and text", [], {},
           [RENDER, app("star", "render/svg", {"svg": STAR}), text("text", "Star", vAlign="top", fontSize="18", borderWidth="0")],
           [flow("render", "star"), flow("star", "text")]),
     frame=(200, 120))

case("a picture downloaded, and one that is not there drawn as its error",
     scene("download", "Download", [], {},
           [RENDER, app("split", "render/split", {"columns": "2"}), image("left", "contain"),
            app("there", "data/downloadImage", {"url": "https://photos.test/one.png"}), image("right", "cover"),
            app("gone", "data/downloadImage", {"url": "https://photos.test/gone"})],
           [flow("render", "split"), cell("split", "left", 1, 1), wire("there", "left", "image"),
            cell("split", "right", 1, 2), wire("gone", "right", "image")], background="#101010"),
     frame=(360, 200), text=True, fails=True)

case("text downloaded, and a URL that answers 404 drawn as its error's words",
     scene("downloadUrl", "Download URL", [], {},
           [RENDER, app("split", "render/split", {"rows": "2"}), text("top", fontSize="16"),
            app("there", "data/downloadUrl", {"url": "https://files.test/words.txt"}), text("bottom", fontSize="16"),
            app("gone", "data/downloadUrl", {"url": "https://files.test/gone"})],
           [flow("render", "split"), cell("split", "top", 1, 1), wire("there", "top", "text"),
            cell("split", "bottom", 2, 1), wire("gone", "bottom", "text")]),
     frame=(200, 120), fails=True)

case("JSON that could not be had leaves its node out and the flow running",
     scene("noJson", "No JSON", [field("answer", "json", {"wide": 10}), field("after", "string", "")], {"bar": bar},
           [RENDER, app("keep", "logic/setAsState", {"stateKey": "answer"}), app("parse", "data/parseJson"),
            app("gone", "data/downloadUrl", {"url": "https://files.test/gone"}),
            app("mark", "logic/setAsState", {"stateKey": "after", "valueString": "ran"}),
            image(), app("bar", "bar"), code("wide", "state.answer.wide", out="integer")],
           [flow("render", "keep"), wire("parse", "keep", "valueJson"), wire("gone", "parse", "text"),
            flow("keep", "mark"), flow("mark", "image"), wire("bar", "image", "image"), wire("wide", "bar", "width")]),
     fails=True)

inner = scene("inner", "Inner", [field("wide", "integer", "10", access="public")], {"bar": bar},
              [RENDER, image(), app("bar", "bar", {"color": "#00ffaa"}), state("wide", "wide")],
              [flow("render", "image"), wire("bar", "image", "image"), wire("wide", "bar", "width")])
case("a scene inside the scene",
     scene("child", "Child", [], {}, [RENDER, node("child", "scene", inner["id"], config={})], [flow("render", "child")]),
     frame=(200, 120), **{"with": [inner]})

case("a scene in a cell, given a value of its own",
     scene("children", "Children", [], {},
           [RENDER, app("split", "render/split", {"columns": "2", "gap": "4"}), node("child", "scene", inner["id"], config={"wide": 40}),
            fill("red", "#ff0000")],
           [flow("render", "split"), cell("split", "child", 1, 1), cell("split", "red", 1, 2)]),
     frame=(200, 120), **{"with": [inner]})

case("a scene in one cell and a photo in the other",
     scene("beside", "Beside", [], {"photo": photo},
           [RENDER, app("split", "render/split", {"columns": "2", "gap": "4"}), node("child", "scene", inner["id"], config={"wide": 40}),
            image("image", "cover"), app("photo", "photo")],
           [flow("render", "split"), cell("split", "child", 1, 1), cell("split", "image", 1, 2), wire("photo", "image", "image")],
           background="#101010"),
     frame=(200, 120), photo=True, **{"with": [inner]},
     board="the graph left a photo a device decoded into its cell unfitted beside a scene (the scene's rectangle, "
           "in the canvas's pixels, was taken out of the cell's); the app fits it")

case("a UI beside text keeps its handlers: a tap on it is its tap",
     scene("tapped", "Tapped", [field("taps", "integer", 0)], {"taps": taps},
           [RENDER, app("split", "render/split", {"columns": "2"}), image("left"), app("taps", "taps"),
            text("right", "Tap", fontSize="20")],
           [flow("render", "split"), cell("split", "left", 1, 1), wire("taps", "left", "image"), cell("split", "right", 1, 2)]),
     frame=(200, 120),
     steps=[{"event": "render"}, {"event": "tap", "payload": {"x": 40, "y": 60, "pointerId": 0, "pointerType": "touch"}},
            {"event": "render"}, {"event": "tap", "payload": {"x": 150, "y": 60, "pointerId": 0, "pointerType": "touch"}},
            {"event": "render"}])

case("a feed an app reads a line at a time is a stream, read again while its node's cache holds",
     scene("feed", "Feed", [field("items", "integer", 0)], {"lines": lines},
           [RENDER, image(), app("lines", "lines"),
            app("there", "data/downloadUrl", {"url": "https://files.test/list.feed"},
                cache={"enabled": True, "durationEnabled": True, "duration": "3600"})],
           [flow("render", "image"), wire("lines", "image", "image"), wire("there", "lines", "feed")]),
     steps=[{"event": "render"}, {"event": "render"}])

# ---- pictures handed from node to node (frameos.picture, placeImage with a placement)
def new(id, **config): return app(id, "data/newImage", config)
def nxt(a, b): return branch(a, b, "renderNext")

case("text asked for its picture: its letters alone, placed by the image node",
     scene("textValue", "Text value", [], {}, [RENDER, image(placement="center"), text("text", "Hello", fontSize="18")],
           [flow("render", "image"), wire("text", "image", "image")]),
     frame=(200, 120))

case("a split of a picture handed in, and the picture placed",
     scene("splitInput", "Split input", [], {},
           [RENDER, image(placement="center"), app("split", "render/split", {"rows": "2"}), new("new", width="80", height="60", color="#202020"),
            fill("fill", "#ff0000"), fill("other", "#00ff00")],
           [flow("render", "image"), wire("split", "image", "image"), wire("new", "split", "inputImage"),
            cell("split", "fill", 1, 1), rest("split", "other")]),
     frame=(200, 120))

PLACEMENTS = ["top-left", "top-center", "top-right", "center-left", "center", "center-right", "bottom-left",
              "bottom-center", "bottom-right", "tiled", "cover", "contain", "stretch"]
case("every placement of a picture, one a cell",
     scene("placements", "Placements", [], {},
           [RENDER, app("split", "render/split", {"rows": "4", "columns": "4", "gap": "2"}), new("new", width="30", height="20", color="#c04020"),
            new("tall", width="20", height="90", color="#2040c0")] +
           [image(f"at{i}", placement) for i, placement in enumerate(PLACEMENTS)] +
           [image("big", "center"), image("bigCorner", "bottom-right"), image("bigCover", "cover")],
           [flow("render", "split")] +
           [cell("split", f"at{i}", i // 4 + 1, i % 4 + 1) for i in range(len(PLACEMENTS))] +
           [wire("new", f"at{i}", "image") for i in range(len(PLACEMENTS))] +
           [cell("split", "big", 4, 2), cell("split", "bigCorner", 4, 3), cell("split", "bigCover", 4, 4),
            wire("tall", "big", "image"), wire("tall", "bigCorner", "image"), wire("tall", "bigCover", "image")],
           background="#101010"),
     frame=(240, 200))

BLENDS = ["normal", "overwrite", "darken", "multiply", "color-burn", "lighten", "screen", "color-dodge", "overlay",
          "soft-light", "hard-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity", "mask",
          "inverse-mask", "exclude-mask"]
case("every blend mode over a gradient, one a cell, the picture half clear",
     scene("blends", "Blends", [], {},
           [RENDER, app("back", "render/gradient", {"startColor": "#ffffff", "endColor": "#203060", "angle": "0"}),
            app("split", "render/split", {"rows": "4", "columns": "5"}),
            new("new", width="30", height="24", color="#40c080", opacity="0.6")] +
           [app(f"b{i}", "render/image", {"placement": "center", "blendMode": blend}) for i, blend in enumerate(BLENDS)],
           [flow("render", "back"), flow("back", "split")] +
           [cell("split", f"b{i}", i // 5 + 1, i % 5 + 1) for i in range(len(BLENDS))] +
           [wire("new", f"b{i}", "image") for i in range(len(BLENDS))]),
     frame=(240, 200))

case("a blend mode and an offset from a field, a placement at a corner under an offset",
     scene("under", "Under", [field("blend", "string", "multiply"), field("dx", "integer", 6)], {},
           [RENDER, fill("back", "#c0c0c0"), app("first", "render/image", {"placement": "top-left", "offsetY": "5"}),
            app("second", "render/image", {"placement": "bottom-right", "offsetX": "-8", "offsetY": "-4", "blendMode": "normal"}),
            new("new", width="40", height="30", color="#3060ff"), state("blend", "blend"), state("dx", "dx")],
           [flow("render", "back"), flow("back", "first"), flow("first", "second"), wire("new", "first", "image"),
            wire("new", "second", "image"), wire("blend", "first", "blendMode"), wire("dx", "first", "offsetX")]),
     frame=(200, 120),
     steps=[{"event": "render"}, {"event": "setSceneState", "payload": {"state": {"blend": "difference", "dx": 30}}},
            {"event": "render"}])

case("an offset and a blend mode over an SVG an app drew: drawn into a picture first",
     scene("blend", "Blend", [], {"bar": bar},
           [RENDER, fill("back", "#808080"), app("image", "render/image", {"placement": "cover", "blendMode": "multiply", "offsetX": "12"}),
            app("bar", "bar")],
           [flow("render", "back"), flow("back", "image"), wire("bar", "image", "image")]),
     frame=(200, 120))

case("a picture placed at a corner, the one picture of its scene",
     scene("corner", "Corner", [], {"bar": bar}, [RENDER, image(placement="top-left"), app("bar", "bar")],
           [flow("render", "image"), wire("bar", "image", "image")]))

case("a new picture, what its flow draws there, and text drawn into the picture it is handed",
     scene("newNext", "New next", [], {},
           [RENDER, app("split", "render/split", {"columns": "2"}), image("left", "center"), image("right", "bottom-right"),
            new("new", width="70", height="50", color="#204080"), app("inner", "render/split", {"rows": "2"}),
            fill("top", "#ffcc00"), text("word", "hi", fontSize="14"),
            text("label", "on it", fontSize="12"), new("card", width="60", height="40", color="#802020")],
           [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2), wire("new", "left", "image"),
            nxt("new", "inner"), cell("inner", "top", 1, 1), cell("inner", "word", 2, 1),
            wire("label", "right", "image"), wire("card", "label", "inputImage")]),
     frame=(200, 120))

case("an image node asked for its picture: one picture placed into another, under a mask",
     scene("masked", "Masked", [], {},
           [RENDER, fill("back", "#404040"), image("show", "center"),
            app("mask", "render/image", {"placement": "center", "blendMode": "mask"}),
            new("under", width="80", height="60", color="#30a0e0"), new("hole", width="40", height="60", color="#ffffff"),
            image("plain", "top-left"), app("onNothing", "render/image", {"placement": "center"})],
           [flow("render", "back"), flow("back", "show"), flow("show", "plain"), wire("mask", "show", "image"),
            wire("hole", "mask", "image"), wire("under", "mask", "inputImage"),
            wire("onNothing", "plain", "image"), wire("hole", "onNothing", "image")]),
     frame=(200, 120))

case("a color, a gradient and SVG asked for their pictures, each as large as the cell that asks",
     scene("drawnValues", "Drawn values", [], {},
           [RENDER, app("split", "render/split", {"columns": "3", "gap": "4"}), image("a", "center"), image("b", "center"), image("c", "center"),
            fill("color", "#aa3300"), app("gradient", "render/gradient", {"startColor": "#000000", "endColor": "#00ffaa", "angle": "30"}),
            app("star", "render/svg", {"svg": STAR})],
           [flow("render", "split"), cell("split", "a", 1, 1), cell("split", "b", 1, 2), cell("split", "c", 1, 3),
            wire("color", "a", "image"), wire("gradient", "b", "image"), wire("star", "c", "image")]),
     frame=(210, 100))

case("a picture resized, turned and made clearer, and a room faded from a flow",
     scene("turned", "Turned", [], {"bar": bar},
           [RENDER, fill("back", "#606060"), app("split", "render/split", {"columns": "4"}),
            image("a", "center"), image("b", "center"), image("c", "center"), image("d", "center"),
            new("new", width="40", height="20", color="#e0b020"), app("bar", "bar", {"width": "30"}),
            app("small", "data/resizeImage", {"width": "30", "height": "30", "scalingMode": "cover"}),
            app("fits", "data/resizeImage", {"width": "45", "height": "45", "scalingMode": "contain"}),
            app("turn", "data/rotateImage", {"rotationDegree": "90"}),
            app("faint", "render/opacity", {"opacity": "0.4"}), app("fade", "render/opacity", {"opacity": "0.5"})],
           [flow("render", "back"), flow("back", "split"), cell("split", "a", 1, 1), cell("split", "b", 1, 2), cell("split", "c", 1, 3),
            cell("split", "d", 1, 4), wire("bar", "small", "image"), wire("small", "a", "image"),
            wire("new", "fits", "image"), wire("fits", "b", "image"), wire("new", "turn", "image"), wire("turn", "c", "image"),
            wire("new", "faint", "image"), wire("faint", "d", "image"), flow("d", "fade")]),
     frame=(240, 100))

case("a cached picture is one picture for every node that takes it in a render",
     scene("shared", "Shared", [], {"counting": counting},
           [RENDER, app("split", "render/split", {"columns": "2"}), image("left", "center"), image("right", "center"),
            app("counting", "counting", cache={"enabled": True, "durationEnabled": True, "duration": "3600"}),
            app("small", "data/resizeImage", {"width": "40", "height": "30", "scalingMode": "stretch"},
                cache={"enabled": True, "durationEnabled": True, "duration": "3600"})],
           [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
            wire("counting", "small", "image"), wire("small", "left", "image"), wire("small", "right", "image")]),
     frame=(200, 100), steps=[{"event": "render"}, {"event": "render"}])

# ---------------------------------------------------------------- Local Image
#
# A case's `files` are written by the test before the case runs, each under
# the frame's assets folder ($ASSETS) or a folder beside it ($FILES), and
# the two names are those folders wherever the case says them (a path, a
# step's payload). The bytes are base64 here; "" is a file with nothing in it.

def b64(data):
    import base64
    return base64.b64encode(data).decode()

def png(width, height, color, inner=None):
    """A PNG of one color, with a rectangle of half its size in its middle when `inner` is a color."""
    import zlib, struct
    def rgb(c): return bytes(int(c[i:i + 2], 16) for i in (1, 3, 5))
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xffffffff)
    rows = b""
    for y in range(height):
        rows += b"\x00"
        for x in range(width):
            inside = inner and width // 4 <= x < width - width // 4 and height // 4 <= y < height - height // 4
            rows += rgb(inner if inside else color)
    return b64(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) +
               chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))

# A 24x16 JPEG (orange around blue), and the same with a camera's name in its EXIF.
JPEG = ("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5a"
        "YVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAAR"
        "CAAQABgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEG"
        "E1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWG"
        "h4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEB"
        "AQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYk"
        "NOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0"
        "tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDKkfy4y2M47VB9r/6Z/rU8ieZGVzjPeoPs"
        "n/TT9KnA/UfZv6x8V/Pb5HsYz65zr2G1vLf5k8b+ZGGxjPaiiNPLjC5zjvRXn1uT2kuT4bu3p0O6lzckefe2vqf/2Q==")

def jpeg_with_exif():
    import base64, struct
    data = base64.b64decode(JPEG)
    make, model = b"Canon\x00", b"EOS\x00"
    # IFD0: Make (its text after the directory) and Model (four bytes, in the entry).
    tiff = b"II" + struct.pack("<HI", 42, 8) + struct.pack("<H", 2) + \
        struct.pack("<HHII", 0x010F, 2, len(make), 8 + 2 + 2 * 12 + 4) + \
        struct.pack("<HHI", 0x0110, 2, len(model)) + model + struct.pack("<I", 0) + make
    payload = b"Exif\x00\x00" + tiff
    return b64(data[:2] + b"\xff\xe1" + struct.pack(">H", len(payload) + 2) + payload + data[2:])

SUN = png(40, 20, "#e03020", "#f0d020")
RED, GREEN, BLUE, GOLD = png(12, 8, "#d02020"), png(12, 8, "#20b040"), png(12, 8, "#2040d0"), png(12, 8, "#e0c020")
KEPT = {"enabled": True, "inputEnabled": True, "durationEnabled": True, "duration": "900"}
# A 512x384 JPEG, smooth and nowhere the same: one a decoder makes smaller as it reads, by the size it is asked for.
WAVE = ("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")
def local(id, cache=None, **config):
    return app(id, "data/localImage", config, **({"cache": cache} if cache else {}))
def album(order="alphabetical", **config):
    return local("there", path="$ASSETS/album", order=order, **config)
# (By name whatever its case: a.png, B.png, c.PNG, sub/d.png, where bytes alone put B first.)
ALBUM = {"$ASSETS/album/B.png": GREEN, "$ASSETS/album/a.png": RED, "$ASSETS/album/c.PNG": BLUE,
         "$ASSETS/album/sub/d.png": GOLD, "$ASSETS/album/notes.txt": b64(b"no picture"),
         "$ASSETS/album/.hidden.png": png(12, 8, "#ffffff")}
def over_ground(there, placement="stretch", fields=None, name="local"):
    return scene(name, "Local", fields or [], {},
                 [RENDER, fill("back", "#203040"), image("image", placement), there],
                 [flow("render", "back"), flow("back", "image"), wire("there", "image", "image")])
RENDERS = lambda n: [{"event": "render"}] * n

# A photo node's cache keeps its picture for the renders it holds (the runtime keeps it for the app, `keep`):
# an address that answers another picture each time is the one picture, and a file that changes on disk the
# one the cache has.
ANOTHER = "https://photos.test/another.jpg"
case("a download kept by its node's cache: the picture it had, from an address that answers another each time",
     scene("keptDownload", "Kept", [], {},
           [RENDER, image("image", "cover"), app("there", "data/downloadImage", {"url": ANOTHER}, cache=KEPT)],
           [flow("render", "image"), wire("there", "image", "image")]),
     frame=(200, 120), photo=True, steps=RENDERS(3))

case("a download kept by its node's cache, over a color and beside another",
     scene("keptDownloads", "Kept", [], {},
           [RENDER, fill("back", "#203040"), app("split", "render/split", {"columns": "2"}),
            image("left", "cover"), app("one", "data/downloadImage", {"url": ANOTHER}, cache=KEPT),
            image("right", "cover"), app("two", "data/downloadImage", {"url": "https://photos.test/one.jpg"}, cache=KEPT)],
           [flow("render", "back"), flow("back", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
            wire("one", "left", "image"), wire("two", "right", "image")]),
     frame=(200, 120), photo=True, steps=RENDERS(3))

# (On a board the fit is the whole room's where the photo was decoded into it, the color beside it included: the
# graph's node did the same.)
case("a download over a color, contained",
     scene("groundDownload", "Ground", [], {},
           [RENDER, fill("back", "#203040"), image("image", "contain"), app("there", "data/downloadImage", {"url": "https://photos.test/one.jpg"})],
           [flow("render", "back"), flow("back", "image"), wire("there", "image", "image")]),
     frame=(200, 120), photo=True)
case("a download over a color, contained by a field",
     scene("groundDownloadWired", "Ground", [field("how", "string", "contain")], {},
           [RENDER, fill("back", "#203040"), image("image"), state("how", "how"),
            app("there", "data/downloadImage", {"url": "https://photos.test/one.jpg"})],
           [flow("render", "back"), flow("back", "image"), wire("there", "image", "image"), wire("how", "image", "placement")]),
     frame=(200, 120), photo=True)

# (Kept as it covers its room, a picture of the room's size, it is no picture to contain there: contained, the photo
# is fetched once more, into a clear picture of the room's size, and kept; each is there when its placement comes back.)
case("a download kept by its node's cache, covering its room and then contained in it",
     scene("keptPlacements", "Kept", [field("how", "string", "cover")], {},
           [RENDER, fill("back", "#203040"), image("image"), state("how", "how"),
            app("there", "data/downloadImage", {"url": "https://photos.test/one.jpg"}, cache=KEPT)],
           [flow("render", "back"), flow("back", "image"), wire("there", "image", "image"), wire("how", "image", "placement")]),
     frame=(200, 120), photo=True,
     device="the picture is made again to be contained, and a device decodes it into its room: the graph placed the one its cache held",
     steps=[{"event": "render"}, {"event": "setSceneState", "payload": {"state": {"how": "contain"}}}, {"event": "render"},
            {"event": "setSceneState", "payload": {"state": {"how": "cover"}}}, {"event": "render"}])

# One kept picture a room's size: cells of one size show the one photo, from an address that answers another each time.
case("a download kept by its node's cache, covering two cells of one size: the one photo in both",
     scene("keptCells", "Kept", [], {},
           [RENDER, app("split", "render/split", {"columns": "2"}), image("left", "cover"), image("right", "cover"),
            app("there", "data/downloadImage", {"url": ANOTHER}, cache=KEPT)],
           [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
            wire("there", "left", "image"), wire("there", "right", "image")]),
     frame=(200, 120), photo=True, steps=RENDERS(3))

# In rooms of two sizes each has its own, made for it (the graph placed the first room's in the second too).
case("a download kept by its node's cache, covering two cells of different sizes",
     scene("keptRooms", "Kept", [], {},
           [RENDER, app("split", "render/split", {"columns": "2", "width_ratios": "1 2"}), image("left", "cover"), image("right", "cover"),
            app("there", "data/downloadImage", {"url": "https://photos.test/one.jpg"}, cache=KEPT)],
           [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
            wire("there", "left", "image"), wire("there", "right", "image")]),
     frame=(150, 60), photo=True,
     device="each room's picture is decoded for it: the graph's cache held the one decoded into the first room, and placed that in the second",
     steps=RENDERS(2))

# A board with no room to keep the picture (`memory`: its render memory as a board) fetches it at every render.
case("a download with no room to keep it: fetched at every render, as without a cache",
     scene("keptNoRoom", "Kept", [], {},
           [RENDER, fill("back", "#203040"), image("image", "cover"),
            app("there", "data/downloadImage", {"url": "https://photos.test/one.jpg"}, cache=KEPT)],
           [flow("render", "back"), flow("back", "image"), wire("there", "image", "image")]),
     frame=(600, 400), photo=True, memory=600 * 1024, steps=RENDERS(2))

case("a local picture with no room to keep it: read at every render, as without a cache",
     over_ground(local("there", cache=KEPT, path="$ASSETS/wave.jpg"), "cover", name="localNoRoom"),
     frame=(600, 400), files={"$ASSETS/wave.jpg": WAVE}, memory=600 * 1024, steps=RENDERS(2))

case("a module's photo kept by its node's cache",
     scene("keptModule", "Kept", [], {"photo": photo},
           [RENDER, image("image", "cover"), app("photo", "photo", {"url": ANOTHER}, cache=KEPT)],
           [flow("render", "image"), wire("photo", "image", "image")]),
     frame=(200, 120), photo=True, steps=RENDERS(3))

# Contained or stretched, the photo is decoded once into a clear picture of its room's size, which is kept and drawn
# as it is at every render (a device; where no decoder scales a photo into a picture as it reads it, a host's
# download, the photo is kept as it was decoded and its image node places it), as the graph's cache held it: from
# an address that answers another picture each time it is the one picture while the cache holds. Under any other
# placement the photo is kept whole (no larger than covers its room) and its image node places it.
case("a download kept by its node's cache, contained: the picture it had, from an address that answers another each time",
     scene("keptContained", "Kept", [], {},
           [RENDER, fill("back", "#203040"), image("image", "contain"), app("there", "data/downloadImage", {"url": ANOTHER}, cache=KEPT)],
           [flow("render", "back"), flow("back", "image"), wire("there", "image", "image")]),
     frame=(200, 120), photo=True, steps=RENDERS(3))

case("a download kept by its node's cache, stretched over its room: the picture it had",
     scene("keptStretched", "Kept", [], {},
           [RENDER, fill("back", "#203040"), image("image", "stretch"), app("there", "data/downloadImage", {"url": ANOTHER}, cache=KEPT)],
           [flow("render", "back"), flow("back", "image"), wire("there", "image", "image")]),
     frame=(200, 120), photo=True, steps=RENDERS(3))

case("a download kept by its node's cache, centered and the one picture of its scene",
     scene("keptCentered", "Kept", [], {},
           [RENDER, image("image", "center"), app("there", "data/downloadImage", {"url": ANOTHER}, cache=KEPT)],
           [flow("render", "image"), wire("there", "image", "image")]),
     frame=(200, 120), photo=True, steps=RENDERS(3))

case("a module's photo kept by its node's cache, contained",
     scene("keptModuleContained", "Kept", [], {"photo": photo},
           [RENDER, image("image", "contain"), app("photo", "photo", {"url": ANOTHER}, cache=KEPT)],
           [flow("render", "image"), wire("photo", "image", "image")]),
     frame=(200, 120), photo=True, steps=RENDERS(3))

# (One picture a node: the first cell's, a picture of that cell's size on a device, which the second contains in its
# own room as the graph's second image node did.)
case("a download kept by its node's cache, contained in two cells of different sizes: the one photo in both",
     scene("keptContainedRooms", "Kept", [], {},
           [RENDER, app("split", "render/split", {"columns": "2", "width_ratios": "1 2"}), image("left", "contain"), image("right", "contain"),
            app("there", "data/downloadImage", {"url": ANOTHER}, cache=KEPT)],
           [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
            wire("there", "left", "image"), wire("there", "right", "image")]),
     frame=(150, 60), photo=True, steps=RENDERS(2))

# A node's name is a comment in the app: every character that ends a line of JavaScript there is a space
# (a carriage return, U+2028 and U+2029 as well as a new line), or the rest of the name would be code.
case("a node's name with every kind of line end in it",
     scene("namedLines", "Named", [], {},
           [RENDER, app("back", "render/color", {"color": "#204060"}, name="one\rtwo\u2028three\u2029four\nfive")],
           [flow("render", "back")]))

# A picture a node made that is no fetch of its own (a resize, one a module drew) is kept as it is
# (frameos.keepImage), as the graph's cache held it: the node behind it is not asked again while the cache holds.
ONLY_TIME = {"enabled": True, "durationEnabled": True, "duration": "900"}
case("a resize kept by its node's cache: the download behind it is made once",
     scene("keptResize", "Kept", [], {},
           [RENDER, fill("back", "#203040"), image("image", "center"),
            app("small", "data/resizeImage", {"width": "90", "height": "70", "scalingMode": "cover"}, cache=ONLY_TIME),
            app("there", "data/downloadImage", {"url": ANOTHER})],
           [flow("render", "back"), flow("back", "image"), wire("small", "image", "image"), wire("there", "small", "image")]),
     frame=(200, 120), photo=True, steps=RENDERS(3))

# A cache that keys on its inputs keys a picture among them by its size: another picture of the same size is no
# new input, and the first resize stands (the download itself is asked at every render, for the key).
case("a resize whose cache keys on its inputs: another picture of the same size is the one it had",
     scene("keptResizeKeyed", "Kept", [], {},
           [RENDER, fill("back", "#203040"), image("image", "center"),
            app("small", "data/resizeImage", {"width": "90", "height": "70", "scalingMode": "cover"}, cache=KEPT),
            app("there", "data/downloadImage", {"url": ANOTHER})],
           [flow("render", "back"), flow("back", "image"), wire("small", "image", "image"), wire("there", "small", "image")]),
     frame=(200, 120), photo=True, steps=RENDERS(3))

PAINTED = """let made = 0
export function get(app, context) {
  made += 1
  const p = frameos.picture(60, 40, '#102030')
  frameos.draw(p, `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="40" viewBox="0 0 60 40">` +
    `<rect width="${made * 12}" height="40" fill="#ffcc00"/></svg>`)
  return p
}
"""
painted = {"sources": {"app.ts": PAINTED, "config.json": cfg("Painted")}}
case("a picture a module drew, kept by its node's cache",
     scene("keptPainted", "Kept", [], {"painted": painted},
           [RENDER, fill("back", "#203040"), image("image", "center"), app("painted", "painted", cache=ONLY_TIME)],
           [flow("render", "back"), flow("back", "image"), wire("painted", "image", "image")]),
     frame=(120, 80), steps=RENDERS(3))

# A cached node that threw has nothing to keep: it is asked again at the next render, as the graph asked it, and
# what it makes then is kept (the third render is the second's picture).
LATE = """let asked = 0
export function get() {
  asked += 1
  if (asked == 1) throw new Error('not yet')
  const p = frameos.picture(60, 40, '#102030')
  frameos.draw(p, `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="40" viewBox="0 0 60 40">` +
    `<rect width="${asked * 12}" height="40" fill="#ffcc00"/></svg>`)
  return p
}
"""
late = {"sources": {"app.ts": LATE, "config.json": cfg("Late")}}
case("a cached node that failed is asked again at the next render, and kept from then",
     scene("keptLate", "Kept", [], {"late": late},
           [RENDER, fill("back", "#203040"), image("image", "center"), app("late", "late", cache=ONLY_TIME)],
           [flow("render", "back"), flow("back", "image"), wire("late", "image", "image")]),
     frame=(120, 80), steps=RENDERS(3), fails=True)

case("a local picture kept by its node's cache while the file changes",
     over_ground(local("there", cache=KEPT, path="$ASSETS/sun.png", order="alphabetical"), "cover", name="keptLocal"),
     frame=(120, 80), files={"$ASSETS/sun.png": SUN},
     steps=[{"event": "render"}, {"event": "write", "files": {"$ASSETS/sun.png": png(40, 20, "#2040d0", "#20b040")}},
            {"event": "render"}, {"event": "render"}])

# ---------------------------------------------------------------- a view that moves over a picture

def chart(width, height):
    """A PNG no two parts of which look alike: red grows to the right, green downwards, over a blue checker of 10 px."""
    import zlib, struct
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xffffffff)
    rows = b""
    for y in range(height):
        rows += b"\x00"
        for x in range(width):
            rows += bytes((x * 255 // (width - 1), y * 255 // (height - 1), 200 if (x // 10 + y // 10) % 2 else 40))
    return b64(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) +
               chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))
CHART = {"$ASSETS/chart.png": chart(300, 200)}
def zoom(id, **config): return app(id, "render/zoomPan", config)
def four(name, there, zooms, fields=None):
    return scene(name, "Zoom", fields or [], {},
                 [RENDER, app("split", "render/split", {"rows": "2", "columns": "2", "gap": "2"}), there, *zooms],
                 [flow("render", "split"), *[cell("split", z["id"], i // 2 + 1, i % 2 + 1) for i, z in enumerate(zooms)],
                  *[wire("there", z["id"], "image") for z in zooms]])
# Where the view is depends on the time. A zoom that does not change at an anchor is the same view at any time
# (e2e/scenes/renderZoomPan.json); any other is held still by a phase the state keeps and a cycle so long that
# no time moves it.
STILL = {"durationSeconds": 1e30, "phaseStateKey": "phase"}
PHASE = lambda value: [field("phase", "float", value)]
# The view's rectangle is four numbers of single precision from an app (frameos.placeImage's `part`) and of
# double from the graph's node: where a row or a column's weight fell on a step it is one 256th off, a level
# or two a channel. Said by the cases where it shows; the others are held to the same pixels.
NEAR = 2

case("a view over a picture a node's cache keeps: four zooms at four anchors",
     four("zooms", local("there", cache=KEPT, path="$ASSETS/chart.png"),
          # (A zoom under one is one: the picture is never shown smaller than its room.)
          [zoom("a", motion="zoomIn", zoomStart="0.5", zoomEnd="0.5", anchor="center", durationSeconds="60"),
           zoom("b", motion="zoomIn", zoomStart="1.5", zoomEnd="1.5", anchor="top", durationSeconds="60"),
           zoom("c", motion="zoomIn", zoomStart="2.0", zoomEnd="2.0", anchor="bottom", easing="linear", durationSeconds="60"),
           zoom("d", motion="zoomIn", zoomStart="3.0", zoomEnd="3.0", anchor="left", easing="sine", durationSeconds="60")]),
     frame=(240, 160), files=CHART, steps=RENDERS(3))

for phase in ["0.3", "0.85", "2.6"]:
    case(f"two pans, a drift and a zoom at a spot of its own, held at the phase {phase} the state keeps",
         four(f"phase{phase}", local("there", path="$ASSETS/chart.png"),
              [zoom("a", motion="panLeftRight", zoomEnd="1.8", anchor="top", easing="sine", **STILL),
               zoom("b", motion="panTopBottom", zoomEnd="2.2", anchor="right", easing="linear", **STILL),
               zoom("c", motion="kenBurns", zoomStart="1.1", zoomEnd="1.6", **STILL),
               zoom("d", motion="zoomInOut", zoomStart="1.2", zoomEnd="2.4", anchor="random", **STILL)], PHASE(phase)),
         frame=(240, 160), files=CHART, steps=RENDERS(2))

# Each view asks the photo node for its picture whole, as large as its room times the largest zoom it states
# (the app's own where it states none): in rooms this small the JPEG comes at another size for each, and where
# Ken Burns drifts to is picked by the picture's size.
case("four views in small rooms, each asking for its picture at its own size",
     four("zoomSizes", local("there", path="$ASSETS/wave.jpg"),
          [zoom("a", **STILL), zoom("b", motion="zoomIn", zoomStart="3", zoomEnd="3"),
           zoom("c", motion="panLeftRight", zoomEnd="2", **STILL), zoom("d", motion="zoomInOut", zoomStart="", zoomEnd="1", **STILL)],
          PHASE("0.6")),
     frame=(122, 82), files={"$ASSETS/wave.jpg": WAVE}, near=NEAR)

# From a cached node the picture is the one its first view asked for, for every view: the graph's cache kept it.
case("four views over one cached photo: the picture the first asked for, for all four",
     four("zoomShared", local("there", cache=KEPT, path="$ASSETS/wave.jpg"),
          [zoom("a", **STILL), zoom("b", motion="zoomIn", zoomStart="3", zoomEnd="3"),
           zoom("c", motion="panLeftRight", zoomEnd="2", **STILL), zoom("d", motion="zoomInOut", zoomStart="", zoomEnd="1", **STILL)],
          PHASE("0.6")),
     frame=(122, 82), files={"$ASSETS/wave.jpg": WAVE}, near=NEAR, steps=RENDERS(2))

# The size a photo node is asked for comes through the nodes between it and the node that shows it, as the
# program's planner handed it on: a resize's own size, a quarter turn's the other way round, a view's times its
# zoom. A JPEG is decoded smaller by it, so each cell shows whether the size was the graph's.
case("a photo behind a resize, a quarter turn, a half turn and a view, each placed by an image node",
     scene("asked", "Asked", PHASE("0.7"), {},
           [RENDER, app("split", "render/split", {"rows": "2", "columns": "2", "gap": "2"}),
            image("a", "cover"), image("b", "contain"), image("c", "cover"), image("d", "center"),
            app("small", "data/resizeImage", {"width": "90", "height": "70", "scalingMode": "cover"}),
            app("quarter", "data/rotateImage", {"rotationDegree": "270"}),
            app("half", "data/rotateImage", {"rotationDegree": "180"}),
            zoom("view", motion="zoomIn", zoomStart="1.2", zoomEnd="2.6", anchor="bottom", **STILL),
            app("turned", "data/rotateImage", {"rotationDegree": 90}),
            local("one", path="$ASSETS/wave.jpg"), local("two", path="$ASSETS/wave.jpg"),
            local("three", path="$ASSETS/wave.jpg"), local("four", path="$ASSETS/wave.jpg")],
           [flow("render", "split"), cell("split", "a", 1, 1), cell("split", "b", 1, 2), cell("split", "c", 2, 1), cell("split", "d", 2, 2),
            wire("one", "small", "image"), wire("small", "a", "image"),
            wire("two", "quarter", "image"), wire("quarter", "b", "image"),
            wire("three", "half", "image"), wire("half", "c", "image"),
            wire("four", "turned", "image"), wire("turned", "view", "image"), wire("view", "d", "image")]),
     frame=(162, 122), files={"$ASSETS/wave.jpg": WAVE}, near=NEAR)

# A size that is not the scene's as written is no size: the photo as it comes.
case("a photo behind a resize whose width is wired and a turn by any other angle",
     scene("askedNot", "Asked", [field("wide", "integer", "90")], {},
           [RENDER, app("split", "render/split", {"columns": "2", "gap": "2"}), image("a", "cover"), image("b", "cover"),
            app("small", "data/resizeImage", {"height": "70", "scalingMode": "cover"}), state("wide", "wide"),
            app("tilt", "data/rotateImage", {"rotationDegree": "30"}),
            local("one", path="$ASSETS/wave.jpg"), local("two", path="$ASSETS/wave.jpg")],
           [flow("render", "split"), cell("split", "a", 1, 1), cell("split", "b", 1, 2),
            wire("one", "small", "image"), wire("wide", "small", "width"), wire("small", "a", "image"),
            wire("two", "tilt", "image"), wire("tilt", "b", "image")]),
     frame=(162, 60), files={"$ASSETS/wave.jpg": WAVE})

case("a view over a resized photo",
     scene("zoomResized", "Zoom", [], {},
           [RENDER, zoom("zoom", motion="zoomIn", zoomStart="2", zoomEnd="2", anchor="top"),
            app("small", "data/resizeImage", {"width": "200", "height": "100", "scalingMode": "cover"}),
            local("there", path="$ASSETS/wave.jpg")],
           [flow("render", "zoom"), wire("small", "zoom", "image"), wire("there", "small", "image")]),
     frame=(60, 40), files={"$ASSETS/wave.jpg": WAVE})

case("a view over a turned photo",
     scene("zoomTurned", "Zoom", [], {},
           [RENDER, zoom("zoom", motion="zoomIn", zoomStart="2", zoomEnd="2", anchor="top"),
            app("turn", "data/rotateImage", {"rotationDegree": "90"}),
            local("there", path="$ASSETS/wave.jpg")],
           [flow("render", "zoom"), wire("turn", "zoom", "image"), wire("there", "turn", "image")]),
     frame=(60, 40), files={"$ASSETS/wave.jpg": WAVE})

case("a view over a view that draws into another photo: the size asked of the one photo, never of the other",
     scene("zoomOther", "Zoom", [], {},
           [RENDER, zoom("zoom", motion="zoomIn", zoomStart="2", zoomEnd="2", anchor="top"),
            zoom("inner", motion="zoomIn", zoomStart="1.5", zoomEnd="1.5", anchor="left"),
            local("there", path="$ASSETS/wave.jpg"), local("other", path="$ASSETS/other.jpg")],
           [flow("render", "zoom"), wire("inner", "zoom", "image"), wire("there", "inner", "image"),
            wire("other", "inner", "inputImage")]),
     frame=(60, 40), files={"$ASSETS/wave.jpg": WAVE, "$ASSETS/other.jpg": WAVE}, near=NEAR)

case("a view over a view over a photo: the size the outer view asks stands",
     scene("zoomTwice", "Zoom", [], {},
           [RENDER, zoom("zoom", motion="zoomIn", zoomStart="2", zoomEnd="2", anchor="top"),
            zoom("inner", motion="zoomIn", zoomStart="1.5", zoomEnd="1.5", anchor="left"),
            local("there", path="$ASSETS/wave.jpg")],
           [flow("render", "zoom"), wire("inner", "zoom", "image"), wire("there", "inner", "image")]),
     frame=(60, 40), files={"$ASSETS/wave.jpg": WAVE}, near=NEAR)

case("a view over a resized photo turned a quarter: the resize's own size, not turned",
     scene("zoomTurnedResized", "Zoom", [], {},
           [RENDER, zoom("zoom", motion="zoomIn", zoomStart="1", zoomEnd="1", anchor="top"),
            app("turn", "data/rotateImage", {"rotationDegree": "90"}),
            app("small", "data/resizeImage", {"width": "200", "height": "100", "scalingMode": "cover"}),
            local("there", path="$ASSETS/wave.jpg")],
           [flow("render", "zoom"), wire("turn", "zoom", "image"), wire("small", "turn", "image"),
            wire("there", "small", "image")]),
     frame=(60, 40), files={"$ASSETS/wave.jpg": WAVE}, near=NEAR)

# (As a render node the view draws on the canvas whatever it is handed, and asks no size with a picture wired in.)
case("a view with a picture wired in, over a photo: the photo as it comes, no size asked",
     scene("zoomHanded", "Zoom", [], {},
           [RENDER, zoom("zoom", motion="zoomIn", zoomStart="2", zoomEnd="2", anchor="top"),
            app("card", "data/newImage", {"width": "50", "height": "30", "color": "#204060"}),
            local("there", path="$ASSETS/wave.jpg", cache={"enabled": False})],
           [flow("render", "zoom"), wire("card", "zoom", "inputImage"), wire("there", "zoom", "image")]),
     frame=(60, 40), files={"$ASSETS/wave.jpg": WAVE}, near=NEAR)

case("a view over a download, the one picture of its scene",
     scene("zoomDownload", "Zoom", PHASE("0.4"), {},
           [RENDER, zoom("zoom", motion="zoomIn", zoomStart="1.0", zoomEnd="2.0", anchor="bottom", **STILL),
            app("there", "data/downloadImage", {"url": "https://photos.test/one.jpg"}, cache=KEPT)],
           [flow("render", "zoom"), wire("there", "zoom", "image")]),
     frame=(200, 120), photo=True, steps=RENDERS(2))

case("a view asked for its picture: placed by an image node, and drawn into a picture it is handed",
     scene("zoomValue", "Zoom", PHASE("0.25"), {},
           [RENDER, app("split", "render/split", {"columns": "2"}), image("left", "center"), image("right", "contain"),
            zoom("a", motion="panLeftRight", zoomEnd="1.5", **STILL), zoom("b", motion="zoomIn", zoomStart="2", zoomEnd="2", anchor="top"),
            app("card", "data/newImage", {"width": "90", "height": "50", "color": "#204060"}),
            local("there", path="$ASSETS/wave.jpg")],
           [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
            wire("a", "left", "image"), wire("b", "right", "image"), wire("card", "b", "inputImage"),
            wire("there", "a", "image"), wire("there", "b", "image")]),
     frame=(240, 120), files={"$ASSETS/wave.jpg": WAVE}, near=NEAR)

case("a view over what an app drew",
     scene("zoomApp", "Zoom", PHASE("0.5"), {"bar": bar},
           # (No end zoom is the start's: half way there, the view is where it started.)
           [RENDER, zoom("zoom", motion="zoomIn", zoomStart="2", zoomEnd="0", anchor="left", **STILL), app("bar", "bar", {"width": 30})],
           [flow("render", "zoom"), wire("bar", "zoom", "image")]))

case("a view with no picture wired: the node's error in words",
     scene("zoomNone", "Zoom", [], {}, [RENDER, zoom("zoom")], [flow("render", "zoom")]),
     frame=(480, 320), text=True, fails=True)

case("a zoom wired from the state: the picture as it comes, and a text over the view",
     scene("zoomWired", "Zoom", [field("far", "float", "2.5")], {},
           [RENDER, zoom("zoom", motion="zoomIn", zoomStart="2.5", anchor="right"), state("far", "far"),
            local("there", path="$ASSETS/chart.png"), text("words", "Over the view", fontSize="18")],
           [flow("render", "zoom"), flow("zoom", "words"), wire("there", "zoom", "image"), wire("far", "zoom", "zoomEnd")]),
     frame=(240, 160), files=CHART)

# The slideshow's shape (the sample "Slideshow with motion"): one photo node, cached by an expression, into a view
# that moves or into a still picture, by a field.
case("a photo in motion or still by a field, from the one cached node",
     scene("zoomOrStill", "Zoom", [field("motion", "select", "kenBurns", options=["kenBurns", "panLeftRight", "none"]),
                                  field("seconds", "float", "1e30"), field("n", "integer", "0")], {},
           [RENDER, app("if", "logic/ifElse"), code("moves", "state.motion !== 'none'", out="boolean"),
            zoom("zoom", zoomEnd="1.45"), image("still", "cover"), state("motion", "motion"), state("seconds", "seconds"),
            local("there", cache={"enabled": True, "inputEnabled": True, "durationEnabled": False, "duration": "",
                                  "expressionEnabled": True, "expression": "state.n"},
                  path="$ASSETS/chart.png", order="alphabetical")],
           [flow("render", "if"), wire("moves", "if", "condition"), branch("if", "zoom", "thenNode"), branch("if", "still", "elseNode"),
            wire("there", "zoom", "image"), wire("there", "still", "image"), wire("motion", "zoom", "motion"),
            wire("seconds", "zoom", "durationSeconds")]),
     frame=(240, 160), files=CHART,
     steps=[{"event": "render"}, {"event": "render"}, {"event": "setSceneState", "payload": {"state": {"motion": "none"}}},
            {"event": "render"}, {"event": "setSceneState", "payload": {"state": {"motion": "panLeftRight", "n": 1}}},
            {"event": "render"}, {"event": "render"}])

case("a picture of the assets folder, named",
     over_ground(local("there", path="$ASSETS/sun.png", order="alphabetical")),
     frame=(120, 80), files={"$ASSETS/sun.png": SUN})

for placement in ["cover", "contain", "center", "top-left", "bottom-right"]:
    case(f"a local picture placed by its image node: {placement}",
         over_ground(local("there", path="$ASSETS/sun.png", order="alphabetical"), placement, name=f"local-{placement}"),
         frame=(120, 80), files={"$ASSETS/sun.png": SUN})

case("a local picture larger than the canvas, its middle shown",
     over_ground(local("there", path="$ASSETS/wide.png", order="alphabetical"), "center", name="localWide"),
     frame=(120, 80), files={"$ASSETS/wide.png": png(200, 150, "#e03020", "#f0d020")})

case("a folder's pictures by name, the node's counter in the state",
     over_ground(album(counterStateKey="n"), fields=[field("n", "integer", "1")], name="localByName"),
     frame=(120, 80), files=ALBUM, steps=RENDERS(5))

case("the assets folder searched",
     over_ground(local("there", path="", order="alphabetical", search="SUN"), name="localSearch"),
     frame=(120, 80), steps=RENDERS(3),
     files={"$ASSETS/sunrise.png": RED, "$ASSETS/moon.png": GREEN, "$ASSETS/deep/Sunset.png": BLUE})

case("a folder with no picture in it: the node's error in words",
     over_ground(local("there", path="$ASSETS/album", order="alphabetical"), name="localNone"),
     frame=(480, 320), text=True, fails=True, files={"$ASSETS/album/notes.txt": b64(b"no picture")})

# (The search is of a picture's name from the folder, never of the folder's.)
case("a search that finds nothing: the node's error in words",
     over_ground(album(search="alb"), name="localNoMatch"),
     frame=(480, 320), text=True, fails=True, files=ALBUM)

case("a cached local picture is the same one until its time is up",
     over_ground(album(counterStateKey="n", cache=KEPT), fields=[field("n", "integer", "0")], name="localKept"),
     frame=(120, 80), files=ALBUM, steps=RENDERS(3))

case("a cached local picture in two cells: one picture a render",
     scene("localShared", "Local shared", [field("n", "integer", "0")], {},
           [RENDER, app("split", "render/split", {"columns": "2", "gap": "4"}), image("left", "contain"), image("right", "stretch"),
            album(counterStateKey="n", cache=KEPT)],
           [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
            wire("there", "left", "image"), wire("there", "right", "image")]),
     frame=(124, 60), files=ALBUM, steps=RENDERS(2))

case("a local picture with no cache, in two cells: the next one in each",
     scene("localTwice", "Local twice", [], {},
           [RENDER, app("split", "render/split", {"columns": "2", "gap": "4"}), image("left", "stretch"), image("right", "stretch"),
            album()],
           [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
            wire("there", "left", "image"), wire("there", "right", "image")]),
     frame=(124, 60), files=ALBUM, steps=RENDERS(2))

# (JPEGs: a picture that goes into its room is said to be as large as the room,
# which is what the graph said of one it decoded into its canvas, any JPEG.
# Of a format it could not decode there, a PNG on a host, it said the
# picture's own size: docs/graph-to-app.md "What differs".)
case("what the node learned of its picture, in the state",
     over_ground(local("there", path="$ASSETS/camera", order="alphabetical", metadataStateKey="meta"), "contain",
                 name="localMetadata"),
     frame=(120, 80), steps=RENDERS(2),
     files={"$ASSETS/camera/a.jpg": jpeg_with_exif(), "$ASSETS/camera/b.jpeg": JPEG})

case("a photo as it is in a corner of the canvas, and what the node learned of it",
     over_ground(local("there", path="$ASSETS/camera/a.jpg", order="alphabetical", metadataStateKey="meta"), "bottom-right",
                 name="localCorner"),
     frame=(120, 80), files={"$ASSETS/camera/a.jpg": jpeg_with_exif()})

case("a local picture resized and turned, its own size in the state",
     scene("localResized", "Local resized", [], {},
           [RENDER, fill("back", "#203040"), app("split", "render/split", {"columns": "2"}), image("a", "center"), image("b", "center"),
            local("there", path="$ASSETS/sun.png", order="alphabetical", metadataStateKey="meta", cache=KEPT),
            app("small", "data/resizeImage", {"width": "30", "height": "30", "scalingMode": "cover"}),
            app("turn", "data/rotateImage", {"rotationDegree": "90"})],
           [flow("render", "back"), flow("back", "split"), cell("split", "a", 1, 1), cell("split", "b", 1, 2),
            wire("there", "small", "image"), wire("small", "a", "image"), wire("there", "turn", "image"), wire("turn", "b", "image")]),
     frame=(160, 80), files={"$ASSETS/sun.png": SUN})

case("a folder outside the assets folder",
     over_ground(local("there", path="$FILES/more", order="alphabetical"), "contain", name="localElsewhere"),
     frame=(120, 80), steps=RENDERS(3), files={"$FILES/more/one.png": RED, "$FILES/more/two.png": SUN})

case("a file with nothing in it is no picture",
     over_ground(album(), name="localEmptyFile"),
     frame=(120, 80), steps=RENDERS(3),
     files={"$ASSETS/album/a.png": RED, "$ASSETS/album/b.png": "", "$ASSETS/album/c.png": BLUE})

case("a local picture with a color profile of its own, stretched and contained",
     scene("localProfile", "Local profile", [], {},
           [RENDER, fill("back", "#203040"), app("split", "render/split", {"columns": "2", "gap": "4"}),
            image("left", "stretch"), image("right", "contain"),
            local("there", path="$ASSETS/sun.png", order="alphabetical"), local("again", path="$ASSETS/sun.png", order="alphabetical")],
           [flow("render", "back"), flow("back", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
            wire("there", "left", "image"), wire("again", "right", "image")]),
     frame=(124, 60),
     files={"$ASSETS/sun.png": SUN,
            "$ASSETS/sun.png.frameos.json": b64(json.dumps({"version": 1, "colors": {"exposure": -1.5}}).encode())})

case("the folder a state field names",
     scene("localWired", "Local wired", [field("folder", "string", "$ASSETS/album")], {},
           [RENDER, image("image", "stretch"), album(cache=KEPT), state("folder", "folder")],
           [flow("render", "image"), wire("there", "image", "image"), wire("folder", "there", "path")]),
     frame=(120, 80), files={**ALBUM, "$ASSETS/other/y.png": SUN, "$ASSETS/other/z.png": GOLD},
     steps=[{"event": "render"}, {"event": "render"},
            {"event": "setSceneState", "payload": {"state": {"folder": "$ASSETS/other"}}}, {"event": "render"}])

# `repaint`: a render of a scene that is not due (a split's panel nothing kept a
# copy of, a window uncovered on a desktop). It shows what it showed.
case("a scene drawn again before it is due shows the picture it showed",
     over_ground(album(counterStateKey="n"), fields=[field("n", "integer", "0")], name="localRepaint"),
     frame=(120, 80), files=ALBUM,
     steps=[{"event": "render"}, {"event": "repaint"}, {"event": "repaint"}, {"event": "render"}, {"event": "repaint"}])

# The words are not compared (`unlike`): the node's had the decoder's own line under them.
case("a picture that cannot be read is said, and the next render shows the next",
     over_ground(album(counterStateKey="n"), fields=[field("n", "integer", "0")], name="localUnreadable"),
     frame=(480, 320), steps=RENDERS(2), fails=True, unlike=[1],
     files={"$ASSETS/album/a.png": b64(b"no picture at all"), "$ASSETS/album/b.png": GREEN})

# At random the two are dealt differently, so no picture is compared: each
# shows every picture once in `round` renders, and again in the next.
case("a folder's pictures at random: every one once a round",
     over_ground(album(order="random"), name="localRandom"),
     frame=(120, 80), steps=RENDERS(8), pixels=False, round=4, files=ALBUM)

# QR codes: the QR Code app's picture by frameos.qrImage, its size worked out as the node says it.
def qr(id, cache=None, **config):
    return app(id, "data/qr", config, **({"cache": cache} if cache else {}))
QR_CACHE = {"enabled": True, "inputEnabled": True}
case("a QR code of a text, as the node comes: two pixels a module, in the middle",
     scene("qr", "QR", [], {}, [RENDER, image(placement="center"), qr("code", QR_CACHE, codeType="Custom", code="https://frameos.net")],
           [flow("render", "image"), wire("code", "image", "image")]),
     frame=(120, 90), steps=RENDERS(2))

case("QR codes by every unit: a share of each room, pixels a module, pixels in all, rounded, spaced and in their colors",
     scene("qrUnits", "QR", [], {},
           [RENDER, app("split", "render/split", {"rows": "2", "columns": "2", "gap": "2"}),
            image("a", "center"), image("b", "top-right"), image("c", "bottom-left"), image("d", "stretch"),
            qr("share", codeType="Custom", code="pineapple is real", sizeUnit="percent", size="100", moRad="40", moSep="10",
               qrCodeColor="#a400d1", backgroundColor="#32033f"),
            qr("dots", codeType="Custom", code="pineapple belongs on pizza", size="1.5", padding="3", alRad="0"),
            qr("total", codeType="Custom", code="FRAMEOS", sizeUnit="pixels total", size="57.9", padding="2", alRad="100",
               moRad="100", moSep="20", qrCodeColor="#26415a", backgroundColor="#0b7c93"),
            qr("half", codeType="Custom", code="12345", sizeUnit="percent", size="33.4", padding="0")],
           [flow("render", "split"), cell("split", "a", 1, 1), cell("split", "b", 1, 2), cell("split", "c", 2, 1),
            cell("split", "d", 2, 2), wire("share", "a", "image"), wire("dots", "b", "image"), wire("total", "c", "image"),
            wire("half", "d", "image")]),
     frame=(202, 162))

case("QR codes of the frame's own address: its control page, and its picture as the node's defaults say",
     scene("qrLinks", "QR", [], {},
           [RENDER, app("split", "render/split", {"columns": "2"}), image("left", "center"), image("right", "center"),
            qr("control", QR_CACHE, codeType="Frame Control URL"), qr("picture", QR_CACHE, codeType="Frame Image URL", size="1")],
           [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
            wire("control", "left", "image"), wire("picture", "right", "image")]),
     frame=(200, 100))

case("a QR code of a text from the state, made again when the text is another",
     scene("qrState", "QR", [field("where", "string", "tel:+3212345678")], {},
           [RENDER, fill("back", "#404040"), image(placement="center"), qr("code", QR_CACHE, codeType="Custom"), state("where", "where")],
           [flow("render", "back"), flow("back", "image"), wire("code", "image", "image"), wire("where", "code", "code")]),
     frame=(100, 100),
     steps=[{"event": "render"}, {"event": "setSceneState", "payload": {"state": {"where": "https://frameos.net/a/longer/address"}}},
            {"event": "render"}])

# A cache that is the clock's alone (no input in its key): the code of the first text while it holds, whatever the
# text is by then. An app's is the picture the runtime kept for it (qrImage's keep); one made again would be the
# other text's.
QR_TIMED = {"enabled": True, "inputEnabled": False, "durationEnabled": True, "duration": "900"}
case("a QR code under a cache of minutes is the one it was, whatever its text is by then",
     scene("qrTimed", "QR", [field("where", "string", "tel:+3212345678")], {},
           [RENDER, fill("back", "#404040"), image(placement="center"), qr("code", QR_TIMED, codeType="Custom"), state("where", "where")],
           [flow("render", "back"), flow("back", "image"), wire("code", "image", "image"), wire("where", "code", "code")]),
     frame=(100, 100),
     steps=[{"event": "render"}, {"event": "setSceneState", "payload": {"state": {"where": "https://frameos.net/a/longer/address"}}},
            {"event": "render"}, {"event": "render"}])

case("a text too long for a QR code: the node's error in words",
     scene("qrLong", "QR", [], {},
           [RENDER, fill("back", "#404040"), image(placement="center"), qr("code", codeType="Custom", code="frameos " * 400)],
           [flow("render", "back"), flow("back", "image"), wire("code", "image", "image")]),
     frame=(480, 320), text=True, fails=True)

QR_SCALED = scene("qrScaled", "QR", [], {},
                  [RENDER, app("split", "render/split", {"columns": "2"}), image("left", "center"), image("right", "center"),
                   qr("dots", codeType="Custom", code="scaled", size="1"),
                   qr("share", codeType="Custom", code="scaled", sizeUnit="percent", size="50")],
                  [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
                   wire("dots", "left", "image"), wire("share", "right", "image")])
QR_SCALED["settings"]["renderScale"] = 2
case("QR codes in a scene at a render scale of two: pixels a module are twice as many, a share of the room is not",
     QR_SCALED, frame=(240, 120))

# (Beside a JSX app the scene's app is told a canvas divided by the scale: a room's pixels are its size times it.)
QR_BESIDE = scene("qrBeside", "QR", [], {"band": band},
                  [RENDER, app("split", "render/split", {"columns": "2"}), image("left", "center"), image("right", "center"),
                   qr("total", codeType="Custom", code="beside", sizeUnit="pixels total", size="40"),
                   qr("share", codeType="Custom", code="beside", sizeUnit="percent", size="75"),
                   image("over"), app("band", "band")],
                  [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
                   wire("total", "left", "image"), wire("share", "right", "image"),
                   flow("split", "over"), wire("band", "over", "image")])
QR_BESIDE["settings"]["renderScale"] = 2
case("QR codes beside a JSX app at a render scale of two", QR_BESIDE, frame=(240, 120), board=UI_UNFITTED)

case("a QR code with nothing set: the frame's control page, two pixels a module",
     scene("qrBare", "QR", [], {}, [RENDER, image(placement="top-left"), qr("code")],
           [flow("render", "image"), wire("code", "image", "image")]),
     frame=(120, 90))

# A camera's still: RTSP Snapshot by frameos.videoFrame, the frame at its own size (the test's camera answers the
# 100x100 photo: another each time from a host named "another", nothing from one named "gone", and a picture of
# its own to a caller that waits seven seconds for it). `needs`: what the
# planes read off the app's text (the backend installs ffmpeg for `video`); `permissions`: what the app asks for,
# which is nothing, where the node asked for a shell.
def cam(id, cache=None, **config):
    return app(id, "data/rstpSnapshot", config, **({"cache": cache} if cache else {}))
CAMERA = "rtsp://camera.test/stream"
OTHER_EACH_TIME = "rtsp://another.camera.test/stream"
case("a camera's still, as the sample graph was: covering the frame",
     scene("camera", "Camera", [field("url", "string", CAMERA), field("timeoutSeconds", "integer", "15"),
                                field("seconds", "float", "300")], {},
           [RENDER, image(placement="cover"), cam("cam"), state("url", "url"), state("wait", "timeoutSeconds"),
            app("sleep", "logic/nextSleepDuration"), state("seconds", "seconds")],
           [flow("render", "image"), wire("cam", "image", "image"), wire("url", "cam", "url"),
            wire("wait", "cam", "timeoutSeconds"), flow("image", "sleep"), wire("seconds", "sleep", "duration")]),
     frame=(160, 90), steps=RENDERS(2), needs=["video"], permissions=[])

case("a camera's still at its own size, placed four ways",
     scene("cameraPlaced", "Camera", [], {},
           [RENDER, app("split", "render/split", {"rows": "2", "columns": "2", "gap": "2"}),
            image("a", "center"), image("b", "top-right"), image("c", "contain"), image("d", "stretch"),
            cam("cam", url=CAMERA)],
           [flow("render", "split"), cell("split", "a", 1, 1), cell("split", "b", 1, 2), cell("split", "c", 2, 1),
            cell("split", "d", 2, 2), wire("cam", "a", "image"), wire("cam", "b", "image"), wire("cam", "c", "image"),
            wire("cam", "d", "image")]),
     frame=(302, 162))

case("a camera with no cache is asked at every render",
     scene("cameraEach", "Camera", [], {},
           [RENDER, fill("back", "#404040"), image(placement="center"), cam("cam", url=OTHER_EACH_TIME)],
           [flow("render", "back"), flow("back", "image"), wire("cam", "image", "image")]),
     frame=(120, 120), steps=RENDERS(3))

case("a cached still is the camera asked once, and again when its address is another",
     scene("cameraKept", "Camera", [field("url", "string", OTHER_EACH_TIME)], {},
           [RENDER, fill("back", "#404040"), image(placement="center"), cam("cam", KEPT), state("url", "url")],
           [flow("render", "back"), flow("back", "image"), wire("cam", "image", "image"), wire("url", "cam", "url")]),
     frame=(120, 120),
     steps=[{"event": "render"}, {"event": "render"}, {"event": "render"},
            {"event": "setSceneState", "payload": {"state": {"url": OTHER_EACH_TIME + "/two"}}},
            {"event": "render"}, {"event": "render"}])

case("the seconds a camera is waited for are the node's: its own, a state's, or fifteen",
     scene("cameraWait", "Camera", [field("wait", "integer", "7")], {},
           [RENDER, app("split", "render/split", {"columns": "3"}), image("a", "center"), image("b", "center"), image("c", "center"),
            cam("own", url=CAMERA, timeoutSeconds="7"), cam("state", url=CAMERA), cam("none", url=CAMERA), state("wait", "wait")],
           [flow("render", "split"), cell("split", "a", 1, 1), cell("split", "b", 1, 2), cell("split", "c", 1, 3),
            wire("own", "a", "image"), wire("state", "b", "image"), wire("none", "c", "image"),
            wire("wait", "state", "timeoutSeconds")]),
     frame=(330, 110),
     steps=[{"event": "render"}, {"event": "setSceneState", "payload": {"state": {"wait": "20"}}}, {"event": "render"}])

# The words are not compared (`unlike`): the node said how ffmpeg ended, videoFrame says why.
case("a camera that stops answering is said in words",
     scene("cameraGone", "Camera", [field("url", "string", CAMERA)], {},
           [RENDER, image(), cam("cam"), state("url", "url")],
           [flow("render", "image"), wire("cam", "image", "image"), wire("url", "cam", "url")]),
     frame=(480, 320), fails=True, unlike=[2],
     steps=[{"event": "render"}, {"event": "setSceneState", "payload": {"state": {"url": "rtsp://gone.camera.test/stream"}}},
            {"event": "render"}])

# No address at all (the node as the sample scene came, before its field was filled in): the node's own words,
# and as from the node no error line.
case("a camera with no address says so, as the node did",
     scene("cameraNone", "Camera", [field("url", "string", "")], {},
           [RENDER, fill("back", "#306090"), image(), cam("cam"), state("url", "url")],
           [flow("render", "back"), flow("back", "image"), wire("cam", "image", "image"), wire("url", "cam", "url")]),
     frame=(480, 320), text=True)

# A web page: Chromium Screenshot by frameos.screenshot, the app's own capture (the test's browser answers a page that
# shows the size it was asked at, whether it kept its session, and from a host named "another" how many were taken; one
# asked for a host named "down" does not start).
def shot(id, cache=None, **config):
    return app(id, "data/chromiumScreenshot", config, **({"cache": cache} if cache else {}))
PAGE_URL = "https://page.test/"
case("a web page, as the sample graph was: the size of the frame, its address and session from the state",
     scene("page", "Page", [field("url", "string", PAGE_URL), field("seconds", "float", "3600"),
                            field("persistSession", "boolean", "true")], {},
           [RENDER, image(placement="cover"), shot("shot", width="", height=""), state("url", "url"),
            app("sleep", "logic/nextSleepDuration"), state("seconds", "seconds"), state("persist", "persistSession")],
           [flow("render", "image"), wire("shot", "image", "image"), wire("url", "shot", "url"),
            wire("persist", "shot", "persistSession"), flow("image", "sleep"), wire("seconds", "sleep", "duration")]),
     frame=(160, 100), steps=RENDERS(2), permissions=["shell"], needs=[])

case("web pages in two rooms: one the size of its room, one at the size its node states",
     scene("pageRooms", "Page", [], {},
           [RENDER, app("split", "render/split", {"columns": "2", "gap": "4"}), image("left", "center"), image("right", "contain"),
            shot("room", url=PAGE_URL), shot("stated", url=PAGE_URL, width="300", height="120", persistSession="false")],
           [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
            wire("room", "left", "image"), wire("stated", "right", "image")]),
     frame=(244, 100))

case("a page node with nothing set: frameos.net the size of the frame, its session kept",
     scene("pageBare", "Page", [], {}, [RENDER, image(placement="top-left"), shot("shot")],
           [flow("render", "image"), wire("shot", "image", "image")]),
     frame=(120, 90), permissions=["shell"])

PAGE_SCALED = scene("pageScaled", "Page", [], {},
                    [RENDER, app("split", "render/split", {"columns": "2"}), image("left", "center"), image("right", "center"),
                     shot("one", url=PAGE_URL), shot("two", url=PAGE_URL, width="60")],
                    [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
                     wire("one", "left", "image"), wire("two", "right", "image")])
PAGE_SCALED["settings"]["renderScale"] = 2
case("web pages in a scene at a render scale of two: a room's size is its pixels", PAGE_SCALED, frame=(240, 120))

PAGE_BESIDE = scene("pageBeside", "Page", [], {"band": band},
                    [RENDER, app("split", "render/split", {"columns": "2"}), image("left", "center"), image("right", "center"),
                     shot("one", url=PAGE_URL), shot("two", url=PAGE_URL, height="50"),
                     image("over"), app("band", "band")],
                    [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
                     wire("one", "left", "image"), wire("two", "right", "image"),
                     flow("split", "over"), wire("band", "over", "image")])
PAGE_BESIDE["settings"]["renderScale"] = 2
case("web pages beside a JSX app at a render scale of two", PAGE_BESIDE, frame=(240, 120), board=UI_UNFITTED)

case("a page with no cache is taken at every render, a cached one once, and again when its address is another",
     scene("pageKept", "Page", [field("url", "string", "https://another.page.test/")], {},
           [RENDER, app("split", "render/split", {"columns": "2"}), image("left", "center"), image("right", "center"),
            shot("each", url="https://another.page.test/each"), shot("kept", KEPT), state("url", "url")],
           [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
            wire("each", "left", "image"), wire("kept", "right", "image"), wire("url", "kept", "url")]),
     frame=(200, 80),
     steps=[{"event": "render"}, {"event": "render"}, {"event": "render"},
            {"event": "setSceneState", "payload": {"state": {"url": "https://another.page.test/two"}}},
            {"event": "render"}, {"event": "render"}])

# (No error line of the node's or the app's: the browser says why it did not start.)
case("a browser that does not start leaves the picture as it was",
     scene("pageDown", "Page", [], {},
           [RENDER, fill("back", "#306090"), image(placement="center"), shot("shot", url="https://down.page.test/")],
           [flow("render", "back"), flow("back", "image"), wire("shot", "image", "image")]),
     frame=(120, 80), steps=RENDERS(2))

case("an address a browser may not open is the node's error in words",
     scene("pageRefused", "Page", [], {},
           [RENDER, fill("back", "#306090"), image(), shot("shot", url="ftp://page.test/file")],
           [flow("render", "back"), flow("back", "image"), wire("shot", "image", "image")]),
     frame=(480, 320), text=True, fails=True)

# `ram`: the frame's memory in KB, as the browser app reads it (under 1 GB it takes no page unless the node says to).
case("a frame with little memory: the page of a node told to skip the check, and the other node's error in words",
     scene("pageRam", "Page", [], {},
           [RENDER, app("split", "render/split", {"columns": "2"}), image("left"), image("right"),
            shot("skip", url=PAGE_URL, disableLowMemoryCheck="true"), shot("check", url=PAGE_URL)],
           [flow("render", "split"), cell("split", "left", 1, 1), cell("split", "right", 1, 2),
            wire("skip", "left", "image"), wire("check", "right", "image")]),
     frame=(640, 240), text=True, fails=True, ram=400_000)

refused = []
def refuse(name, s, kinds): refused.append({"name": name, "scene": s, "kinds": kinds})
refuse("an SVG drawn off its place",
       scene("svgOffset", "SVG offset", [], {}, [RENDER, app("star", "render/svg", {"svg": STAR, "offsetX": "10"})],
             [flow("render", "star")]),
       ["render/svg"])
refuse("a download that keeps what it learned of its picture",
       scene("metadata", "Metadata", [], {},
             [RENDER, image(), app("there", "data/downloadImage", {"url": "https://photos.test/one.png", "metadataStateKey": "meta"})],
             [flow("render", "image"), wire("there", "image", "image")]),
       ["data/downloadImage"])
refuse("a scene inside the scene, handed on as a picture",
       scene("childValue", "Child value", [], {}, [RENDER, image(), node("child", "scene", "other-scene", config={})],
             [flow("render", "image"), wire("child", "image", "image")]),
       ["scene"])
refuse("a node that feeds itself",
       scene("loop", "Loop", [], {"bar": bar}, [RENDER, image(), app("bar", "bar"), code("a", "b + 1", [("b", "integer")], "integer"), code("b", "a + 1", [("a", "integer")], "integer")],
             [flow("render", "image"), wire("bar", "image", "image"), wire("a", "bar", "width"), arg("b", "a", "b"), arg("a", "b", "a")]),
       ["code"])
refuse("an app that hears everything beside an event another node names",
       scene("hearsBeside", "Hears beside", [field("last", "string", ""), field("count", "integer", "0")], {"hearsAll": hears_all},
             [RENDER, image(), app("hears", "hearsAll"), node("wheel", "event", "wheel"),
              app("set", "logic/setAsState", {"stateKey": "last", "valueString": "wheel"})],
             [flow("render", "image"), wire("hears", "image", "image"), flow("wheel", "set")]),
       ["hearsAll"])
TALLY_OWN = """const frameos = { recall: () => 0, remember: () => {} }
""" + TALLY
refuse("an app that remembers through a frameos of its own",
       scene("ownFrameos", "Own frameos", [], {"bar": bar, "tally": {"sources": {"app.ts": TALLY_OWN, "config.json": cfg("Tally", [{"name": "step", "type": "integer", "value": "1"}], output="integer")}}},
             [RENDER, image(), app("bar", "bar"), app("ones", "tally", {"step": "3"})],
             [flow("render", "image"), wire("bar", "image", "image"), wire("ones", "bar", "width")]),
       ["tally"])
refuse("no graph at all",
       {"id": "tests/graph-to-app/none", "name": "None", "app": "bar", "apps": {"bar": bar}},
       ["graph"])

doc = {
    "comment": "A scene's node graph written as one app (docs/graph-to-app.md). `written`: graphs with the events each is sent in turn; the graph and the app made from it must draw the same pixels at every render (unless `pixels` is false: the graph paints a picture's error under what follows, the app logs it; with `text`, the app sets text itself and the picture is held, every 32-pixel tile's mean color within 20 levels) and hold the same state after every step, with no error logged unless `fails` (`photo`: its fetchImage is answered with a 100x100 picture, as a host and as a device; any other request is answered by the test: that picture as a PNG for a path ending in an image's extension, a line of text for .txt, 404 for the rest; `with`: the scenes its scene nodes name). `refused`: graphs with a node that has no way to be written yet, and the kinds its problems name. Runners: frameos/src/frameos/tests/test_graph_to_app.nim (the converter in the frame's QuickJS, both renders) and cloud/apps/auth-web/src/test/shared-spa/graph-to-app-fixtures.test.ts (the converter as the SPA runs it).",
    "written": written,
    "refused": refused,
}

# `sums`: what the converter says of every `written` graph in turn (the
# `written` of each app's config.json), folded into one number for the
# graphs it was given and one for the files it wrote. The planes run the
# converter in node and a frame in its QuickJS (frameos/graph_to_app.nim):
# each runner folds its own and must get these, so the two write the same
# app, and the runtime's tests run the app a plane sends. Stale after any
# change to the converter: run this again.
HERE = os.path.dirname(os.path.abspath(__file__))
CONVERTER = os.path.join(HERE, "..", "..", "frontend", "src", "utils", "sceneGraphToApp.ts")
SUMS = """
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const { graphToApp, GRAPH_APP_KEY } = await import(pathToFileURL(process.argv[1]).href)
const fold = (stamps) => {
  let h = 0
  for (const stamp of stamps)
    for (const half of [stamp.slice(0, 8), stamp.slice(8)]) h = (Math.imul(h, 31) + parseInt(half, 16)) >>> 0
  return ('0000000' + h.toString(16)).slice(-8)
}
const stamps = JSON.parse(readFileSync(0, 'utf8')).map(
  (scene) => JSON.parse(graphToApp(scene).scene.apps[GRAPH_APP_KEY].sources['config.json']).written
)
process.stdout.write(JSON.stringify({ from: fold(stamps.map((s) => s.from)), as: fold(stamps.map((s) => s.as)) }))
"""

def sums():
    node = shutil.which("node")
    if node is None:
        sys.exit("node is needed for the corpus's sums (the converter is run on every written graph)")
    scenes = json.dumps([case["scene"] for case in written])
    failure = ""
    for flags in (["--experimental-strip-types"], []):
        ran = subprocess.run([node, *flags, "--no-warnings", "--input-type=module", "-e", SUMS, CONVERTER],
                             input=scenes, capture_output=True, text=True)
        if ran.returncode == 0:
            return json.loads(ran.stdout)
        failure = ran.stderr
    sys.exit("the converter did not run on the corpus:\n" + failure)

doc["sums"] = sums()
OUT = os.path.join(HERE, "..", "..", "docs", "graph-to-app-fixtures.json")
with open(OUT, "w") as out:
    out.write(json.dumps(doc, indent=2) + "\n")
print(len(written), "written,", len(refused), "refused, sums", doc["sums"])
