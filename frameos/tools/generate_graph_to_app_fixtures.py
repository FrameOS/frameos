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

case("an app that listens hears its events",
     scene("hears", "Hears", [field("lastKey", "string", "")], {"hears": hears},
           [RENDER, image(), app("hears", "hears")],
           [flow("render", "image"), wire("hears", "image", "image")]),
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
refuse("a QR code",
       scene("qr", "QR", [], {}, [RENDER, image(placement="center"), app("code", "data/qr", {"code": "https://frameos.net"})],
             [flow("render", "image"), wire("code", "image", "image")]),
       ["data/qr"])
refuse("a picture zoomed and panned",
       scene("zoom", "Zoom", [], {"bar": bar}, [RENDER, app("zoom", "render/zoomPan", {}), app("bar", "bar")],
             [flow("render", "zoom"), wire("bar", "zoom", "image")]),
       ["render/zoomPan"])
refuse("a scene inside the scene, handed on as a picture",
       scene("childValue", "Child value", [], {}, [RENDER, image(), node("child", "scene", "other-scene", config={})],
             [flow("render", "image"), wire("child", "image", "image")]),
       ["scene"])
refuse("a node that feeds itself",
       scene("loop", "Loop", [], {"bar": bar}, [RENDER, image(), app("bar", "bar"), code("a", "b + 1", [("b", "integer")], "integer"), code("b", "a + 1", [("a", "integer")], "integer")],
             [flow("render", "image"), wire("bar", "image", "image"), wire("a", "bar", "width"), arg("b", "a", "b"), arg("a", "b", "a")]),
       ["code"])
refuse("no graph at all",
       {"id": "tests/graph-to-app/none", "name": "None", "app": "bar", "apps": {"bar": bar}},
       ["graph"])

doc = {
    "comment": "A scene's node graph written as one app (docs/graph-to-app.md). `written`: graphs with the events each is sent in turn; the graph and the app made from it must draw the same pixels at every render (unless `pixels` is false: the graph paints a picture's error under what follows, the app logs it; with `text`, the app sets text itself and the picture is held, every 32-pixel tile's mean color within 20 levels) and hold the same state after every step, with no error logged unless `fails` (`photo`: its fetchImage is answered with a 100x100 picture, as a host and as a device; any other request is answered by the test: that picture as a PNG for a path ending in an image's extension, a line of text for .txt, 404 for the rest; `with`: the scenes its scene nodes name). `refused`: graphs with a node that has no way to be written yet, and the kinds its problems name. Runners: frameos/src/frameos/tests/test_graph_to_app.nim (the converter in the frame's QuickJS, both renders) and cloud/apps/auth-web/src/test/shared-spa/graph-to-app-fixtures.test.ts (the converter as the SPA runs it).",
    "written": written,
    "refused": refused,
}
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "docs", "graph-to-app-fixtures.json")
with open(OUT, "w") as out:
    out.write(json.dumps(doc, indent=2) + "\n")
print(len(written), "written,", len(refused), "refused")
