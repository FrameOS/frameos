## JSX from a JS app, read into the node tree pixie draws and the UI layout
## lays out (`docs/jsx-ui.md`).
##
## The prelude's `__frameosJsx` makes plain `{type, props}` objects (and
## calls function components on the spot), so what an app returns is a tree
## of those. It is read here straight off the JS objects: no markup is
## written in JS and none is parsed in Nim. `<svg>` trees go to pixie as they
## are; anything else is a UI the layout turns into one (`ui/layout.nim`).

import std/[tables, json]
import pixie
import pixie/fileformats/svg
import frameos/js_runtime/burrito
import frameos/js_runtime/jsx_native
import frameos/events_gen
import frameos/ui/theme

{.emit: "/*TYPESECTION*/\n" & FosTreeDecl.}

proc JS_AtomToCString(ctx: ptr JSContext, atom: JSAtom): cstring {.importc, header: "quickjs/quickjs.h".}

const
  # SVG's own camelCase names; every other camelCase prop (strokeWidth) is
  # the kebab-cased attribute (stroke-width), as React writes them.
  keepCamel = ["viewBox", "gradientUnits", "gradientTransform", "preserveAspectRatio"]
  MaxNodes = 20_000
  MaxDepth = 64
  SceneYieldTag = SceneYieldId

{.push raises: [].}

type
  JsxMemo* = object
    ## What the reader keeps of an app's UI between renders.
    sawScene*: bool ## a `<Scene>` or `<yield />` has been read: its UI's layout is searched for them
    sawUrl*: bool ## an `<img src="https://…">` has been read: its UI's layout is searched for them
    handlers*: int ## the handlers (onClick, ...) of the last UI read: they live in its interpreter
    # An app that keeps a tree (jsx_native.nim "The retained tree"): the node
    # of each of its elements and texts, by the fiber's slot.
    viaTree*: bool ## the last UI read came off the tree: its handlers are found there
    nodes: seq[SvgNode]
    spare: seq[int32] ## the slots of `nodes` that are free
    serial: uint32 ## the tree `nodes` is of: an interpreter made anew has another
    themed: bool ## an element with a `look` has been read: another theme reads them all again
    theme: JsonNode ## the theme they were read in

  JsxReader = object
    ctx: ptr JSContext
    images: ptr Table[int, Image]
    nodes: int
    handlers: JSValue  # this render's onClick, onLongPress, ... functions
    handlerCount: int
    memo: ptr JsxMemo
    volatile: bool      # the element read last names a picture by an image ref (FosVolatile)
    fiber: ptr FosFiber # the tree's element being read: its children are its fibers', its handlers its own
    all: bool           # the tree's nodes are all read again (another theme)

proc attrName(name: string): string =
  if name == "className":
    return "class"
  if name in keepCamel:
    return name
  for c in name:
    if c in {'A' .. 'Z'}:
      result.add '-'
      result.add chr(ord(c) + 32)
    else:
      result.add c

proc prop(ctx: ptr JSContext, v: JSValueConst, name: cstring): JSValue {.inline.} =
  JS_GetPropertyStr(ctx, v, name)

proc int32Of(ctx: ptr JSContext, v: JSValueConst): int =
  var value: int32
  if JS_ToInt32(ctx, addr value, v) == 0: value.int else: 0

proc stringProp(ctx: ptr JSContext, v: JSValueConst, name: cstring, value: var string): bool =
  ## Property `name` of `v` when it is a string.
  let prop = ctx.prop(v, name)
  result = jsIsString(prop)
  if result:
    value = toNimString(ctx, prop)
  JS_FreeValue(ctx, prop)

proc jsxTag*(ctx: ptr JSContext, v: JSValueConst): string =
  ## The tag of a JSX element (an object with a string `type` and an object
  ## `props`), or "" for any other value.
  if not jsIsObject(v) or JS_IsArray(ctx, v) != 0 or not ctx.stringProp(v, "type", result):
    return ""
  let props = ctx.prop(v, "props")
  if not jsIsObject(props):
    result = ""
  JS_FreeValue(ctx, props)

proc imageOf(r: JsxReader, v: JSValueConst): Image =
  ## The picture an image ref names: what `frameos.loadAssetImage` returns,
  ## or `frameos.fetchImage`'s result holding one as `image`.
  let
    ctx = r.ctx
    inner = ctx.prop(v, "image")
    target = if jsIsObject(inner): inner else: v
  var kind: string
  if ctx.stringProp(target, "__frameosType", kind) and kind == "imageRef" and not r.images.isNil:
    let id = ctx.prop(target, "id")
    result = r.images[].getOrDefault(ctx.int32Of(id), nil)
    JS_FreeValue(ctx, id)
  JS_FreeValue(ctx, inner)

proc addNodes(r: var JsxReader, v: JSValueConst, into: var seq[SvgNode], depth: int)

proc handlerAttr(r: var JsxReader, name: string, value: JSValueConst, nth: int, attrs: var seq[(string, string)]) =
  ## `onClick={() => ...}` as its node's attribute. The function stays in the
  ## app's context and the node says which: its number in this render's list,
  ## or in a tree the element's block and which of its function props it is
  ## (jsx_native.nim frameos_tree_handler), which no render changes.
  if name.len > 2 and name[0] == 'o' and name[1] == 'n' and name[2] in {'A' .. 'Z'}:
    if r.fiber.isNil:
      discard JS_SetPropertyUint32(r.ctx, r.handlers, r.handlerCount.uint32, JS_DupValue(r.ctx, value))
      attrs.add((attrName(name), $r.handlerCount))
      inc r.handlerCount
    elif r.fiber.handlersAt >= 0 and nth < 32:
      attrs.add((attrName(name), $(r.fiber.handlersAt * 32 + nth)))

proc element(r: var JsxReader, node: var SvgNode, props: JSValueConst, depth: int): string =
  ## What the element with `props` says, read into `node` (its tag is set):
  ## its attributes, its picture, its handlers, and its children unless a
  ## tree reads them from its fibers (r.fiber). Its `look`, for `dressed`.
  let ctx = r.ctx
  var fns = 0 # its function props so far, `children` apart
  if node.tag == "Scene" or node.tag == "yield":
    # A scene's props are its state, typed as JS gave them (`count={3}` is 3):
    # they are the scene's to read, not attributes of an element.
    if not r.memo.isNil:
      r.memo.sawScene = true
    var id = ""
    var json = "{}"
    if jsIsObject(props):
      discard ctx.stringProp(props, "id", id)
      let text = JS_JSONStringify(ctx, props, jsUndefined(ctx), jsUndefined(ctx))
      if jsIsString(text):
        json = toNimString(ctx, text)
      JS_FreeValue(ctx, text)
    # A handler on a <Scene> (`onPointerDown`) is the layout's, not a prop of
    # the scene (JSON leaves functions out, so it makes no copy): it runs when
    # the event reaches the scene there (interpreter.routePointer), so a
    # layout hears that a press went into one of its scenes.
    var handlers: seq[(string, string)]
    if jsIsObject(props):
      var
        tab: ptr UncheckedArray[JSPropertyEnum]
        count: uint32
      if JS_GetOwnPropertyNames(ctx, addr tab, addr count, props, (JS_GPN_STRING_MASK or JS_GPN_ENUM_ONLY).cint) == 0:
        for i in 0 ..< count.int:
          let raw = JS_AtomToCString(ctx, tab[i].atom)
          let name = $raw
          JS_FreeCString(ctx, raw)
          if name != "children":
            let value = JS_GetProperty(ctx, props, tab[i].atom)
            if JS_IsFunction(ctx, value) != 0:
              r.handlerAttr(name, value, fns, handlers)
              inc fns
            JS_FreeValue(ctx, value)
        JS_FreePropertyEnum(ctx, tab, count)
    node.attrs = @[("id", if node.tag == "yield": SceneYieldTag else: id), ("props", json)]
    node.attrs.add handlers
    node.tag = "Scene"
    return
  var
    tab: ptr UncheckedArray[JSPropertyEnum]
    count: uint32
  if jsIsObject(props) and JS_GetOwnPropertyNames(ctx, addr tab, addr count, props,
      (JS_GPN_STRING_MASK or JS_GPN_ENUM_ONLY).cint) == 0:
    for i in 0 ..< count.int:
      let raw = JS_AtomToCString(ctx, tab[i].atom)
      let name = $raw
      JS_FreeCString(ctx, raw)
      if name == "children":
        if r.fiber.isNil:
          let value = JS_GetProperty(ctx, props, tab[i].atom)
          r.addNodes(value, node.children, depth + 1)
          JS_FreeValue(ctx, value)
        continue
      let value = JS_GetProperty(ctx, props, tab[i].atom)
      let isFunction = JS_IsFunction(ctx, value) != 0
      if name in ["src", "href"] and jsIsObject(value) and not isFunction:
        node.image = r.imageOf(value)
        r.volatile = true
      elif name == "src" and node.tag == "img" and jsIsString(value):
        # A URL: fetched by the runtime at the size the layout gives it.
        if not r.memo.isNil:
          r.memo.sawUrl = true
        node.attrs.add(("src", toNimString(ctx, value)))
      elif isFunction:
        # onClick={() => ...}: kept in the app's context, the node says which.
        r.handlerAttr(name, value, fns, node.attrs)
      elif name == "look":
        if jsIsString(value):
          result = toNimString(ctx, value)
      elif name notin ["key", "ref"] and not jsIsNull(value) and not jsIsUndefined(value):
        # A number, a boolean or points={[1, 2, 3, 4]}: what String() makes of it
        node.attrs.add((attrName(name), toNimString(ctx, value)))
      if isFunction:
        inc fns
      JS_FreeValue(ctx, value)
    JS_FreePropertyEnum(ctx, tab, count)

proc dressed(r: var JsxReader, node: SvgNode, look: string): SvgNode =
  ## `node` in the look its element asked for, or as it is.
  result = node
  if look.len > 0:
    # look="button": the desktop's look for that role of its theme where the
    # layout around the frame's scene gives one, as the UIs built in Nim take
    # it (ui/theme.nim, docs/jsx-ui.md "Themes"); its own classes where none
    # does. Not `role`, ARIA's attribute, which an app sets for its own ends.
    # theme.role reads the classes off the first attribute (swapped there, as
    # a seq insert was 230 B of the ESP32's flash).
    if not r.memo.isNil:
      r.memo.themed = true
    var at = 0
    while at < node.attrs.len and node.attrs[at][0] != "class": inc at
    if at == node.attrs.len:
      node.attrs.add(("class", ""))
    if at > 0:
      swap(node.attrs[0], node.attrs[at])
    result = node.role(look)
    if look == "field":
      # A tap anywhere on it is its text field's (ui/layout UiRegion.labelFor).
      result.attrs.add(("look", look))

proc addNodes(r: var JsxReader, v: JSValueConst, into: var seq[SvgNode], depth: int) =
  ## `v` as nodes appended to `into`: a string or number is text, an array
  ## its items, an element itself; null, undefined and booleans are nothing,
  ## as in React.
  let ctx = r.ctx
  if r.nodes >= MaxNodes or depth > MaxDepth or not (jsIsString(v) or jsIsNumber(v) or jsIsObject(v)):
    return
  inc r.nodes
  if not jsIsObject(v):
    into.add SvgNode(text: toNimString(ctx, v))
    return
  if JS_IsArray(ctx, v) != 0:
    let length = ctx.prop(v, "length")
    for i in 0 ..< ctx.int32Of(length):
      let item = JS_GetPropertyUint32(ctx, v, i.uint32)
      r.addNodes(item, into, depth + 1)
      JS_FreeValue(ctx, item)
    JS_FreeValue(ctx, length)
    return
  var node = SvgNode()
  if not ctx.stringProp(v, "type", node.tag):
    # A component an app that keeps a tree left as an element, where no tree
    # reads it (an `<svg>` drawn as it is, `frameos.draw`): run here, as the
    # factory does for every other app. It has no place to keep hooks in.
    let fn = ctx.prop(v, "type")
    if JS_IsFunction(ctx, fn) != 0:
      var props = ctx.prop(v, "props")
      let up = treePause()
      let made = JS_Call(ctx, fn, jsUndefined(ctx), 1, addr props)
      treeLeave(up)
      JS_FreeValue(ctx, props)
      if JS_IsException(made) != 0:
        JS_FreeValue(ctx, JS_GetException(ctx))
      else:
        dec r.nodes
        r.addNodes(made, into, depth)
      JS_FreeValue(ctx, made)
    JS_FreeValue(ctx, fn)
    return
  let props = ctx.prop(v, "props")
  let look = r.element(node, props, depth)
  JS_FreeValue(ctx, props)
  if node.tag == "Scene":
    into.add node
    return
  node = r.dressed(node, look)
  into.add node

proc jsxNode*(ctx: ptr JSContext, v: JSValueConst, images: ptr Table[int, Image],
    holder: JSValueConst, memo: ptr JsxMemo = nil, drawing = false): SvgNode =
  ## The JSX element `v` (see jsxTag) as a node tree. Image refs in `src` or
  ## `href` are looked up in `images`. Handler props (`onClick`) become the
  ## `handlers` of `holder` (the app's entry in the prelude's
  ## `__frameosApps`: the apps of a scene share one context), numbered in
  ## the attributes (`on-click="3"`), until the next tree replaces them.
  ## `drawing`: what `frameos.draw` paints into a canvas, whose handlers mean
  ## nothing and must not replace the UI's.
  var
    reader = JsxReader(ctx: ctx, images: images, handlers: JS_NewArray(ctx), memo: memo)
    nodes: seq[SvgNode]
  reader.addNodes(v, nodes, 0)
  if not memo.isNil and not drawing:
    memo.handlers = reader.handlerCount
    memo.viaTree = false
  if drawing or not jsIsObject(holder):
    JS_FreeValue(ctx, reader.handlers)
  else:
    discard JS_SetPropertyStr(ctx, holder, "handlers", reader.handlers)
  if nodes.len > 0: nodes[0] else: SvgNode(tag: "svg")

proc treeNode(r: var JsxReader, f: ptr FosFiber, depth: int): SvgNode

proc treeChildren(r: var JsxReader, f: ptr FosFiber, into: var seq[SvgNode], depth: int) =
  ## The nodes of what stands under `f`: an element's and a text's own, a
  ## component's and a list's those of what is under them.
  var c = f.child
  while not c.isNil:
    if c.kind <= FosText:
      into.add r.treeNode(c, depth)
    else:
      c.flags = c.flags and not (FosChanged or FosBelow)
      r.treeChildren(c, into, depth)
    c = c.sibling

proc treeNode(r: var JsxReader, f: ptr FosFiber, depth: int): SvgNode =
  ## The node of the element or text at `f`: the one it had while the tree
  ## marked nothing at or under it, the same object, which the layout and
  ## pixie take for unchanged without comparing (ui/layout.nim sameTree).
  let
    ctx = r.ctx
    flags = f.flags
    old = if f.slot >= 0: r.memo.nodes[f.slot] else: nil
  f.flags = flags and not (FosChanged or FosBelow)
  if not old.isNil and (flags and (FosChanged or FosBelow or FosVolatile or FosVolatileBelow)) == 0 and not r.all:
    return old
  var node: SvgNode
  if f.kind == FosText:
    node = SvgNode(text: toNimString(ctx, f.props))
  elif not old.isNil and (flags and (FosChanged or FosWrapped or FosVolatile)) == 0 and not r.all:
    # Only what is in it changed: what it says is what its node said.
    node = SvgNode(tag: old.tag, attrs: old.attrs, image: old.image)
    r.treeChildren(f, node.children, depth + 1)
  else:
    node = SvgNode(tag: toNimString(ctx, f.`type`))
    r.fiber = f
    r.volatile = false
    let look = r.element(node, f.props, depth)
    r.fiber = nil
    if r.volatile:
      # The picture an image ref names is the app's table's, not the props':
      # this element is read at every render, and so the way down to it.
      f.flags = f.flags or FosVolatile
      var up = f.parent
      while not up.isNil and (up.flags and FosVolatileBelow) == 0:
        up.flags = up.flags or FosVolatileBelow
        up = up.parent
    else:
      f.flags = f.flags and not FosVolatile
    if node.tag != "Scene":
      r.treeChildren(f, node.children, depth + 1)
      let inner = node
      node = r.dressed(node, look)
      f.flags = if node == inner: f.flags and not FosWrapped else: f.flags or FosWrapped
  if not old.isNil and old.tag == node.tag and old.text == node.text and old.image == node.image and
      old.attrs == node.attrs and old.children.len == node.children.len:
    # It says what it said (a prop that is a new array of the same numbers,
    # a parent whose children came back the same): the node it had stays.
    var same = true
    for i in 0 ..< node.children.len:
      if old.children[i] != node.children[i]:
        same = false
        break
    if same:
      return old
  if f.slot < 0:
    if r.memo.spare.len > 0:
      f.slot = r.memo.spare.pop()
    else:
      f.slot = r.memo.nodes.len.int32
      r.memo.nodes.add nil
  r.memo.nodes[f.slot] = node
  node

proc treeSync*(ctx: ptr JSContext, tree: JSValueConst, images: ptr Table[int, Image], memo: ptr JsxMemo): SvgNode =
  ## The node tree of an app that keeps a tree (jsx_native.nim "The retained
  ## tree"), after `treeRender`: the fibers it marked read again, every other
  ## node the object it was. Handlers are found through the tree, so a node
  ## names its element and no render's list.
  let t = treeOf(tree)
  if t.isNil:
    return SvgNode(tag: "svg")
  if memo.serial != t.serial:
    # Another tree (the interpreter was made anew): none of these are its.
    memo.serial = t.serial
    memo.nodes.setLen(0)
    memo.spare.setLen(0)
  else:
    for i in 0 ..< t.ndead.int:
      let slot = t.dead[i]
      if slot >= 0 and slot < memo.nodes.len.int32:
        memo.nodes[slot] = nil
        memo.spare.add slot
  t.ndead = 0
  var reader = JsxReader(ctx: ctx, images: images, memo: memo, handlers: jsUndefined(ctx))
  if memo.themed:
    # A look is the theme's of the layout around the scene, which no prop
    # says: another theme reads every node again.
    let theme = if themeSource.isNil: nil else: themeSource()
    reader.all = theme != memo.theme
    memo.theme = theme
  var nodes: seq[SvgNode]
  t.root.flags = t.root.flags and not (FosChanged or FosBelow)
  reader.treeChildren(t.root, nodes, 0)
  memo.handlers = t.handlers.int
  memo.viaTree = true
  if nodes.len > 0: nodes[0] else: SvgNode(tag: "svg")

{.pop.}
