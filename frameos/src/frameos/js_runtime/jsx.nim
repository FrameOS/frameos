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
  JsxKept = object
    id: int
    node: SvgNode
    firstHandler, handlers, nodes: int
    used: bool
    path: seq[int32] ## where its node is in the tree read last (children indexes from the root)

  Joined = object
    ## A template's node with a component under it: what it was put
    ## together into, how many components are under it and how many such
    ## nodes (each of these follows it).
    node, made: SvgNode
    under, inner: int32

  CompOut = object
    ## What a component's run returned, read (jsx_native.nim "The retained
    ## tree"): its nodes, with a placeholder (KidTag) where a component of its
    ## own stands, those components' slots in their order (`kids`), and the
    ## nodes put together (`built`, `gen` counting each time they changed).
    ## An element is a node and nothing more: no fiber, no props kept.
    tmpl: SvgNode  ## its nodes as children of this one: what the next reading compares with
    built: SvgNode ## its nodes put together, the same as `tmpl` with no component of its own
    # Its template's nodes with a component under them, in order: each with
    # the node it was put together into, how many components are under it
    # and how many such nodes, so that one with none changed under it is
    # taken back as it was, not walked.
    joined: seq[Joined]
    kids: seq[int32]
    kidGens: seq[int32]
    gen: int32
    read: bool     ## read in this reading: put together again
    volatile: bool ## a node of it names a picture by its ref: it runs at every whole reading

  JsxMemo* = object
    ## The nodes of elements memo() made (the prelude's), by the number the
    ## walker gave each: memo returns the same element object while its props
    ## are the same, and its nodes are taken back without reading it.
    kept: seq[JsxKept]
    nextId: int
    sawScene*: bool ## a `<Scene>` or `<yield />` has been read: its UI's layout is searched for them
    sawUrl*: bool ## an `<img src="https://…">` has been read: its UI's layout is searched for them
    handlers*: int ## the handlers (onClick, ...) of the last UI read: they live in its interpreter
    # An app that keeps a tree (jsx_native.nim "The retained tree"): what
    # each of its components read, by the component's slot.
    viaTree*: bool ## the last UI read came off the tree: its handlers are found there
    outs: seq[CompOut]
    spare: seq[int32] ## the slots of `outs` that are free
    serial: uint32 ## the tree `nodes` is of: an interpreter made anew has another
    themed: bool ## an element with a `look` has been read: another theme reads them all again
    theme: JsonNode ## the theme they were read in
    themeGen: uint64 ## how many themes there have been: a dressed node's mark says which

  JsxReader = object
    ctx: ptr JSContext
    images: ptr Table[int, Image]
    nodes: int
    handlers: JSValue  # this render's onClick, onLongPress, ... functions
    handlerCount: int
    previous: JSValue  # the last render's, for the handlers of kept nodes
    memo: ptr JsxMemo
    keptCursor: int  # where in memo.kept the next memo()'d element is looked for
    curPath: seq[int32] # the path of the node whose children are being read
    topIndex: int32     # the top node's index in its parent (-1: it is the root)
    track: bool         # paths kept: an app with a signal() record (signalRecords), else nobody splices
    volatile: bool      # the element read last names a picture by an image ref
    # Reading a tree (treeRead): the component whose output is read, its
    # handlers so far (a JS array, by the number their nodes say), and the
    # components of its own found in it.
    inTree: bool
    tree: JSValue
    t: ptr FosTree      # the tree's own: its atoms, made once
    comp: ptr FosFiber
    fns: JSValue
    fnCount: int
    kids: seq[int32]
    compVolatile: bool
    failed: bool        # an exception is pending: the reading stops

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
    if not r.inTree:
      discard JS_SetPropertyUint32(r.ctx, r.handlers, r.handlerCount.uint32, JS_DupValue(r.ctx, value))
      attrs.add((attrName(name), $r.handlerCount))
      inc r.handlerCount
    else:
      # Its component's: a block of its handlers times 32, and which of those.
      let b = treeBlock(r.ctx, r.tree, r.comp, r.fnCount.cint).int
      if b >= 0:
        if jsIsUndefined(r.fns):
          r.fns = JS_NewArray(r.ctx)
        discard JS_SetPropertyUint32(r.ctx, r.fns, r.fnCount.uint32, JS_DupValue(r.ctx, value))
        attrs.add((attrName(name), $(b * 32 + r.fnCount mod 32)))
        inc r.fnCount

proc element(r: var JsxReader, node: var SvgNode, props: JSValueConst, depth: int, myIndex: int32): string =
  ## What the element with `props` says, read into `node` (its tag is set):
  ## its attributes, its picture, its handlers, and its children unless a
  ## tree reads them (r.inTree). Its `look`, for `dressed`.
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
        if not r.inTree:
          let value = JS_GetProperty(ctx, props, tab[i].atom)
          let tracked = r.track and myIndex >= 0
          if tracked: r.curPath.add myIndex
          r.addNodes(value, node.children, depth + 1)
          if tracked: r.curPath.setLen(r.curPath.len - 1)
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
  let myIndex = if depth == 0: r.topIndex else: into.len.int32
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
  # An element memo() made: its number, 0 before the walker gave it one.
  var memoId = -1
  if not r.memo.isNil:
    let mark = ctx.prop(v, "__frameosNode")
    if jsIsNumber(mark):
      memoId = ctx.int32Of(mark)
    JS_FreeValue(ctx, mark)
  var keptAt = -1
  if memoId > 0:
    # From where the last one was found: a tree's memo()'d elements come
    # back in the order they were kept, so a list of a hundred rows finds
    # each at the cursor (a scan of the kept entries from the start for each
    # was quadratic in the list), and a row put in or taken out costs one
    # pass over the gap. A Table here was 600 B of the ESP32's flash.
    let n = r.memo.kept.len
    for step in 0 ..< n:
      let i = (r.keptCursor + step) mod n
      if r.memo.kept[i].id == memoId:
        keptAt = i
        r.keptCursor = i + 1
        break
  if keptAt >= 0:
    # Taken back where its handlers have the numbers they had: copied
    # from the last render's list into this one's at those numbers.
    template kept: untyped = r.memo.kept[keptAt]
    if kept.firstHandler == r.handlerCount:
      for h in kept.firstHandler ..< kept.firstHandler + kept.handlers:
        discard JS_SetPropertyUint32(ctx, r.handlers, h.uint32, JS_GetPropertyUint32(ctx, r.previous, h.uint32))
      r.handlerCount += kept.handlers
      r.nodes += kept.nodes
      kept.used = true
      if r.track:
        kept.path = r.curPath
        if myIndex >= 0: kept.path.add myIndex
      into.add kept.node
      return
  let
    firstHandler = r.handlerCount
    firstNode = r.nodes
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
  let look = r.element(node, props, depth, myIndex)
  JS_FreeValue(ctx, props)
  if node.tag == "Scene":
    into.add node
    return
  node = r.dressed(node, look)
  into.add node
  if memoId >= 0:
    if memoId == 0:
      inc r.memo.nextId
      memoId = r.memo.nextId
      discard JS_SetPropertyStr(ctx, v, "__frameosNode", JS_NewInt32(ctx, memoId.int32))
    r.memo.kept.add JsxKept(id: memoId, node: node, firstHandler: firstHandler,
      handlers: r.handlerCount - firstHandler, nodes: r.nodes - firstNode, used: true)
    if r.track:
      r.memo.kept[^1].path = r.curPath
      if myIndex >= 0: r.memo.kept[^1].path.add myIndex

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
    reader = JsxReader(ctx: ctx, images: images, handlers: JS_NewArray(ctx), memo: memo, topIndex: -1,
      track: signalRecords() > 0,
      previous: if jsIsObject(holder): ctx.prop(holder, "handlers") else: jsUndefined(ctx))
    nodes: seq[SvgNode]
  if not memo.isNil:
    for kept in memo.kept.mitems:
      kept.used = false
  reader.addNodes(v, nodes, 0)
  if not memo.isNil and not drawing:
    memo.handlers = reader.handlerCount
    memo.viaTree = false
  if not memo.isNil:
    # What this render's tree no longer holds is let go.
    var i = 0
    while i < memo.kept.len:
      if memo.kept[i].used: inc i
      else: memo.kept.del(i)
  JS_FreeValue(ctx, reader.previous)
  if drawing or not jsIsObject(holder):
    JS_FreeValue(ctx, reader.handlers)
  else:
    discard JS_SetPropertyStr(ctx, holder, "handlers", reader.handlers)
  if nodes.len > 0: nodes[0] else: SvgNode(tag: "svg")

const
  KidTag = "\x01" ## a template's placeholder: a component of its own stands there
  KidMark = 3'u64 ## a placeholder's mark: no element's (theirs are FNV hashes)

proc mixPlace(h, v: uint64): uint64 {.inline.} =
  ## A list's place in its component's output: the child indexes from the
  ## output's top, mixed (FNV-1a over the words, as frameos_tree_child mixes
  ## a component's index or key into it).
  (h xor v) * 1099511628211'u64

proc slotOf(r: var JsxReader, f: ptr FosFiber): int32 =
  ## The place of `f`'s output in the reader's list, taken when it has none.
  if f.slot < 0:
    if r.memo.spare.len > 0:
      f.slot = r.memo.spare.pop()
    else:
      f.slot = r.memo.outs.len.int32
      r.memo.outs.add CompOut()
  f.slot

proc sameAs(a: seq[SvgNode], b: seq[SvgNode]): bool =
  ## Whether two lists hold the very same nodes.
  if a.len != b.len:
    return false
  for i in 0 ..< a.len:
    if a[i] != b[i]:
      return false
  true

proc nearby(was: SvgNode, at: int, n: SvgNode): SvgNode =
  ## The child of `was` at `at`, else the nearest within three places, that
  ## says what `n` says (its tag, attributes, text and picture; for a text or
  ## a placeholder, no children): a child put in or taken out before it moves
  ## it, as a hole in React's list keeps it. nil for none.
  if was.isNil:
    return nil
  for d in [0, 1, -1, 2, -2, 3, -3]:
    let j = at + d
    if j >= 0 and j < was.children.len:
      let o = was.children[j]
      if o.tag == n.tag and o.text == n.text and o.image == n.image and o.attrs == n.attrs and
          (n.tag.len > 0 and n.tag != KidTag or o.children.len == 0):
        return o
  nil

proc marked(was: SvgNode, at: int, mark: uint64): SvgNode =
  ## The child of `was` at `at`, else the nearest within three places, whose
  ## element said what `mark` says (its tag and props hashed). nil for none.
  if was.isNil:
    return nil
  for d in [0, 1, -1, 2, -2, 3, -3]:
    let j = at + d
    if j >= 0 and j < was.children.len and was.children[j].mark == mark:
      return was.children[j]
  nil

proc within(n: SvgNode, mark: uint64): SvgNode =
  ## The element's own node inside the boxes its look put around it (each the
  ## last child of the one around it: ui/theme.nim role), by its mark; `n`
  ## where the look is the node itself.
  var x = n
  for depth in 0 ..< 8:
    if x.children.len == 0:
      break
    x = x.children[^1]
    if x.mark == mark:
      return x
  n

proc readFull(r: var JsxReader, kind, props: JSValueConst, depth, start: int, look: var string): SvgNode =
  ## The element read in full (element()), its handlers numbered from
  ## `start`, into the slots a hash numbered them in.
  r.fnCount = start
  result = SvgNode(tag: toNimString(r.ctx, kind))
  r.volatile = false
  look = r.element(result, props, depth, -1)
  if r.volatile:
    r.compVolatile = true

proc readComp(r: var JsxReader, f: ptr FosFiber, value: JSValueConst, depth: int)
proc flush(r: var JsxReader, f: ptr FosFiber, depth: int): int

proc readValue(r: var JsxReader, v: JSValueConst, was: SvgNode, into: var seq[SvgNode],
    list: uint64, index: int, depth: int) =
  ## `v`, what stands at `index` of the list `list` of the output of the
  ## component being read, as nodes appended to `into`: a child of `was`
  ## (what stood at this place last time) when it says the same, the same
  ## object, which the layout and pixie take for unchanged without
  ## comparing, and made anew only where something is new; a placeholder
  ## for a component, run where it stands when it is to.
  let ctx = r.ctx
  if r.failed or r.nodes >= MaxNodes or depth > MaxDepth or
      not (jsIsString(v) or jsIsNumber(v) or jsIsObject(v)):
    return
  inc r.nodes
  let at = into.len
  if not jsIsObject(v):
    let text = toNimString(ctx, v)
    if not was.isNil and at < was.children.len:
      let o = was.children[at]
      if o.tag.len == 0 and o.text == text and o.children.len == 0:
        into.add o
        return
    let n = SvgNode(text: text)
    let near = was.nearby(at, n)
    into.add(if near.isNil: n else: near)
    return
  if JS_IsArray(ctx, v) != 0:
    let place = mixPlace(list, index.uint64 + 1)
    let length = JS_GetProperty(ctx, v, r.t.lengthAtom)
    for i in 0 ..< ctx.int32Of(length):
      let item = JS_GetPropertyUint32(ctx, v, i.uint32)
      r.readValue(item, was, into, place, i, depth + 1)
      JS_FreeValue(ctx, item)
      if r.failed:
        break
    JS_FreeValue(ctx, length)
    return
  let
    kind = JS_GetProperty(ctx, v, r.t.typeAtom)
    props = JS_GetProperty(ctx, v, r.t.propsAtom)
  if not jsIsObject(props):
    discard
  elif JS_IsFunction(ctx, kind) != 0:
    # A component: the one that stood here (by its key, else its place),
    # run when it is to; its nodes go in where the placeholder is.
    var run: cint = 0
    let f = treeChild(ctx, r.tree, r.comp, kind, props, list, index.uint32, run)
    if f.isNil:
      r.failed = run < 0 # else the tree is full: what is past it is not drawn
    elif run > 0:
      let made = treeRun(ctx, f)
      if JS_IsException(made) != 0:
        r.failed = true
      else:
        r.readComp(f, made, depth + 1)
      JS_FreeValue(ctx, made)
    elif (f.flags and FosDirtyBelow) != 0 and r.flush(f, depth + 1) < 0:
      r.failed = true
    if not r.failed and not f.isNil:
      r.kids.add r.slotOf(f)
      var near = if was.isNil or at >= was.children.len or was.children[at].tag != KidTag: was.marked(at, KidMark)
        else: was.children[at]
      if near.isNil:
        near = SvgNode(tag: KidTag)
        near.mark = KidMark
      into.add near
  elif jsIsString(kind):
    # An element: its tag and props hashed (treeProps, in C) and taken for
    # the node nearby that said the same, which keeps its attributes; read
    # in full (element()) where none did. Its children are read against
    # that node's, else those of the one at its place. One a theme dresses
    # (`look`) is known by its mark and the theme's number, its children by
    # the element's own node inside the boxes (`within`).
    let start = r.fnCount
    var count = start.int32
    var mark = treeProps(ctx, r.tree, r.comp, kind, props, r.fns, count)
    let themed = (mark and 2) != 0
    if themed:
      mark = mixPlace(mark, r.memo.themeGen) or 3
    var near = if mark == 0: nil else: was.marked(at, mark)
    var inside = if themed and not near.isNil: near.within(mark xor 4) else: near
    var n: SvgNode = nil
    var look = ""
    if near.isNil:
      n = r.readFull(kind, props, depth, start, look)
      if r.volatile:
        mark = 0
      elif not themed:
        n.mark = mark
      near = was.nearby(at, n)
      if near.isNil and not was.isNil and at < was.children.len and was.children[at].tag == n.tag:
        near = was.children[at]
      inside = near
    else:
      r.fnCount = count.int
    var children: seq[SvgNode]
    if (if n.isNil: inside.tag else: n.tag) != "Scene":
      let inner = JS_GetProperty(ctx, props, r.t.childrenAtom)
      r.readValue(inner, inside, children, mixPlace(list, index.uint64 + 1), 0, depth + 1)
      JS_FreeValue(ctx, inner)
    if themed and n.isNil and inside.children.sameAs(children):
      into.add near
    elif themed or look.len > 0:
      if n.isNil:
        # Read in full after all, its handlers numbered again where they
        # were, before its children's.
        let after = r.fnCount
        n = r.readFull(kind, props, depth, start, look)
        r.fnCount = after
      n.children = move(children)
      if mark != 0:
        n.mark = mark xor 4
      let d = r.dressed(n, look)
      if mark != 0:
        d.mark = mark
      into.add d
    elif not near.isNil and (n.isNil or near.tag == n.tag and near.text == n.text and near.attrs == n.attrs and
        near.image == n.image) and near.children.sameAs(children):
      into.add near
    else:
      if n.isNil:
        n = SvgNode(tag: near.tag, attrs: near.attrs, image: near.image)
        n.mark = mark
      n.children = move(children)
      into.add n
  JS_FreeValue(ctx, kind)
  JS_FreeValue(ctx, props)

proc readComp(r: var JsxReader, f: ptr FosFiber, value: JSValueConst, depth: int) =
  ## What the component at `f` returned (`value`), read as its output: its
  ## nodes against what it read last, its components found in it (those not
  ## found leave), its handlers.
  let slot = r.slotOf(f)
  let
    savedComp = r.comp
    savedFns = r.fns
    savedCount = r.fnCount
    savedVolatile = r.compVolatile
  var savedKids = move(r.kids)
  r.comp = f
  r.fns = jsUndefined(r.ctx)
  r.fnCount = 0
  r.kids = @[]
  r.compVolatile = false
  treeChildrenBegin(f)
  let holder = SvgNode()
  r.readValue(value, r.memo.outs[slot].tmpl, holder.children, 0, 0, depth)
  if r.failed:
    JS_FreeValue(r.ctx, r.fns)
  else:
    treeChildrenEnd(r.ctx, r.tree, f)
    treeSetHandlers(r.ctx, r.tree, f, r.fns, r.fnCount.cint)
    template o: untyped = r.memo.outs[slot]
    o.tmpl = holder
    o.kids = move(r.kids)
    o.volatile = r.compVolatile
    o.read = true
  r.comp = savedComp
  r.fns = savedFns
  r.fnCount = savedCount
  r.compVolatile = savedVolatile
  r.kids = move(savedKids)

proc flush(r: var JsxReader, f: ptr FosFiber, depth: int): int =
  ## The components at and under `f` that were marked (their state, a signal
  ## they read), run and read again, parents first. 1: the root is one, which
  ## is the app's get(), the caller's to run; -1: one threw.
  f.flags = f.flags and not FosDirtyBelow
  if treeMarked(f):
    if f.parent.isNil:
      return 1
    let made = treeRun(r.ctx, f)
    if JS_IsException(made) != 0:
      return -1
    r.readComp(f, made, depth)
    JS_FreeValue(r.ctx, made)
    if r.failed:
      return -1
  var c = f.child
  while not c.isNil:
    if (c.flags and FosDirtyBelow) != 0:
      let state = r.flush(c, depth + 1)
      if state != 0:
        return state
    c = c.sibling
  0

type Joining = object
  ## A putting together under way: where it is in the kids and the joined
  ## nodes of the last one (`k`, `j`), and the new joined nodes.
  k, j: int
  joined: seq[Joined]

proc putTogether(r: var JsxReader, nodes: seq[SvgNode], o: ptr CompOut, read: bool, p: var Joining): seq[SvgNode] =
  ## `nodes` of a template, the placeholders' components' nodes in their
  ## place: a node with none under it is the node itself, one with some the
  ## node it was put together into last time where none of them changed
  ## (not walked again unless the template was read again: `read`), else a
  ## new node over its children.
  for n in nodes:
    if n.tag == KidTag:
      if p.k < o.kids.len:
        result.add r.memo.outs[o.kids[p.k]].built.children
      inc p.k
      continue
    if n.children.len == 0:
      result.add n
      continue
    let was = p.j < o.joined.len and o.joined[p.j].node == n
    if not read:
      if not was:
        result.add n # no component under it
        continue
      # The template is as it was: its components' places are too.
      let last = o.joined[p.j]
      var moved = false
      for q in p.k ..< min(p.k + last.under, o.kids.len):
        if r.memo.outs[o.kids[q]].gen != o.kidGens[q]:
          moved = true
          break
      if not moved:
        result.add last.made
        for t in p.j .. p.j + last.inner:
          p.joined.add o.joined[t]
        p.k += last.under
        p.j += 1 + last.inner
        continue
    let (k0, at, old) = (p.k, p.joined.len, if was: o.joined[p.j].made else: nil)
    if was: inc p.j
    p.joined.add Joined(node: n)
    let children = r.putTogether(n.children, o, read, p)
    if p.k == k0:
      # No component under it after all (a template read again).
      p.joined.setLen(at)
      result.add n
      continue
    let made = if not old.isNil and old.children.sameAs(children): old
      else: SvgNode(tag: n.tag, text: n.text, attrs: n.attrs, children: children, image: n.image)
    p.joined[at].made = made
    p.joined[at].under = int32(p.k - k0)
    p.joined[at].inner = int32(p.joined.len - at - 1)
    result.add made

proc assemble(r: var JsxReader, f: ptr FosFiber) =
  ## The nodes of `f` and the components under it put together, where it or
  ## one of them was read: the others are the nodes they were. A component's
  ## `gen` moves only when its nodes are other objects, so one that ran again
  ## and said what it said stops there.
  var c = f.child
  while not c.isNil:
    r.assemble(c)
    c = c.sibling
  if f.slot < 0:
    return
  let o = addr r.memo.outs[f.slot]
  var moved = o.read or o.kidGens.len != o.kids.len
  for i in 0 ..< o.kids.len:
    if moved: break
    moved = r.memo.outs[o.kids[i]].gen != o.kidGens[i]
  if not moved:
    return
  let read = o.read or o.kidGens.len != o.kids.len
  o.read = false
  var built = o.tmpl
  if o.kids.len > 0:
    var p: Joining
    built = SvgNode(children: r.putTogether(o.tmpl.children, o, read, p))
    o.joined = move(p.joined)
  else:
    o.joined.setLen(0)
  o.kidGens.setLen(o.kids.len)
  for i in 0 ..< o.kids.len:
    o.kidGens[i] = r.memo.outs[o.kids[i]].gen
  if o.built.isNil or not o.built.children.sameAs(built.children):
    o.built = built
    inc o.gen

proc settle(r: var JsxReader, t: ptr FosTree): int =
  ## What the reading marked, run until nothing is (eight rounds at most: a
  ## component that sets its state at every run is left as it is).
  for pass in 0 ..< 8:
    if result != 0 or (t.root.flags and FosDirtyBelow) == 0:
      break
    result = r.flush(t.root, 0)

proc treeThemeMoved*(memo: ptr JsxMemo, commit: bool): bool =
  ## A look is the theme's of the layout around the scene, which no prop
  ## says: whether another theme is there since the last reading, which then
  ## runs every component again. `commit`: this reading goes ahead, and the
  ## theme is the one it read with.
  if memo.isNil or not memo.themed:
    return false
  let theme = if themeSource.isNil: nil else: themeSource()
  result = theme != memo.theme
  if commit:
    memo.theme = theme
    if result:
      inc memo.themeGen

proc markAgain(memo: ptr JsxMemo, f: ptr FosFiber, all: bool) =
  ## The components to run at a whole reading: those whose output names a
  ## picture by its ref (which can be another since), every one with `all`.
  var c = f.child
  while not c.isNil:
    if all or (c.slot >= 0 and c.slot < memo.outs.len.int32 and memo.outs[c.slot].volatile):
      treeMark(c)
    markAgain(memo, c, all)
    c = c.sibling

proc treeRead*(ctx: ptr JSContext, tree: JSValueConst, element: JSValueConst, images: ptr Table[int, Image],
    memo: ptr JsxMemo, root: var SvgNode): int =
  ## A reading of an app's tree (jsx_native.nim "The retained tree"): what
  ## get() returned (`element`; undefined: only the components a handler
  ## marked), its components run where they stand and read, the marked ones
  ## settled, the effects run (and what they mark), and the nodes put
  ## together into `root`. 0 done, 1 get() is to run (its own state was set,
  ## or another theme came with no get()), 2 get() is to run again before
  ## anything is drawn (an effect set its state), -1 a component threw (the
  ## exception pending).
  let t = treeOf(tree)
  if t.isNil:
    root = SvgNode(tag: "svg")
    return 0
  let whole = not jsIsUndefined(element)
  let rethemed = treeThemeMoved(memo, commit = whole)
  if rethemed and not whole:
    return 1
  if memo.serial != t.serial:
    # Another tree (the interpreter was made anew): none of these are its.
    memo.serial = t.serial
    memo.outs.setLen(0)
    memo.spare.setLen(0)
  else:
    for i in 0 ..< t.ndead.int:
      let slot = t.dead[i]
      if slot >= 0 and slot < memo.outs.len.int32:
        memo.outs[slot] = CompOut()
        memo.spare.add slot
  t.ndead = 0
  if not treeBegin(ctx, tree):
    return -1
  var r = JsxReader(ctx: ctx, images: images, memo: memo, handlers: jsUndefined(ctx),
    previous: jsUndefined(ctx), inTree: true, tree: tree, t: t, fns: jsUndefined(ctx))
  var state = 0
  if whole:
    markAgain(memo, t.root, rethemed)
    discard treeBroken(tree, 0)
    r.readComp(t.root, element, 0)
    if r.failed:
      state = -1
  elif treeBroken(tree, -1):
    state = 1
  if state == 0:
    state = r.settle(t)
  # The effects, once what the reading marked has run: before the tree is
  # drawn, so what they set is drawn with it (no second refresh of a slow
  # panel), and what that runs has its effects too, a few times over.
  var byEffect = false
  for pass in 0 ..< 8:
    if state != 0:
      break
    var ran: cint = 0
    if treeEffects(ctx, tree, ran) < 0:
      state = -1
      break
    if ran == 0 and (t.root.flags and FosDirtyBelow) == 0:
      break
    state = r.settle(t)
    if state == 1:
      byEffect = true
  # get() set its own state as it ran: its next run's; an effect set it: get()
  # runs again before this render draws (2).
  if whole and state == 1:
    state = if byEffect: 2 else: 0
  if state < 0:
    discard treeBroken(tree, 1)
  treeEnd(tree)
  if state in [0, 2]:
    r.assemble(t.root)
    let built = if t.root.slot >= 0: memo.outs[t.root.slot].built else: nil
    root = if built.isNil or built.children.len == 0: SvgNode(tag: "svg") else: built.children[0]
  memo.handlers = t.handlers.int
  memo.viaTree = true
  state

proc splicedAt(n: SvgNode, path: seq[int32], at: int, repl: SvgNode): SvgNode =
  ## `n` with the node at `path` (from `at`) replaced by `repl`: the nodes on
  ## the way copied, every other node the same object, which the layout and
  ## pixie take for unchanged.
  if at >= path.len:
    return repl
  let i = path[at].int
  if n.isNil or i < 0 or i >= n.children.len:
    return nil
  let child = splicedAt(n.children[i], path, at + 1, repl)
  if child.isNil:
    return nil
  result = SvgNode(tag: n.tag, text: n.text, attrs: n.attrs, children: n.children, image: n.image,
    path: n.path, offset: n.offset)
  result.children[i] = child

proc jsxSplice*(ctx: ptr JSContext, root: SvgNode, oldId: int, element: JSValueConst,
    images: ptr Table[int, Image], holder: JSValueConst, memo: ptr JsxMemo): SvgNode =
  ## `element`, a memo()'d component's new element (a signal it read was set),
  ## read where the element numbered `oldId` was in `root`, its handlers at
  ## the numbers the old one's had: the new root. nil when it cannot be (the
  ## old one is not in the tree, or its handlers changed in number): a whole
  ## get() then.
  if memo.isNil or not jsIsObject(holder):
    return nil
  var at = -1
  for i in 0 ..< memo.kept.len:
    if memo.kept[i].id == oldId:
      at = i
      break
  if at < 0:
    return nil
  let old = memo.kept[at]
  let handlers = ctx.prop(holder, "handlers")
  if not jsIsObject(handlers):
    JS_FreeValue(ctx, handlers)
    return nil
  var reader = JsxReader(ctx: ctx, images: images, handlers: handlers, memo: memo,
    previous: JS_DupValue(ctx, handlers), handlerCount: old.firstHandler, track: true,
    topIndex: (if old.path.len > 0: old.path[^1] else: -1'i32))
  if old.path.len > 0:
    reader.curPath = old.path[0 ..< old.path.len - 1]
  reader.keptCursor = at
  var nodes: seq[SvgNode]
  reader.addNodes(element, nodes, 0)
  JS_FreeValue(ctx, reader.previous)
  JS_FreeValue(ctx, handlers)
  if nodes.len != 1 or reader.handlerCount - old.firstHandler != old.handlers:
    return nil
  # The old element's entry goes (the new one has its own), and so do those
  # of the memo()'d elements around it: what they hold is the old element.
  var kept = 0
  for i in 0 ..< memo.kept.len:
    var around = memo.kept[i].id == oldId or memo.kept[i].path.len < old.path.len
    if around and memo.kept[i].id != oldId:
      for j in 0 ..< memo.kept[i].path.len:
        if memo.kept[i].path[j] != old.path[j]:
          around = false
          break
    if not around:
      if kept != i: memo.kept[kept] = move memo.kept[i]
      inc kept
  memo.kept.setLen(kept)
  splicedAt(root, old.path, 0, nodes[0])

proc jsxSplicePairs*(ctx: ptr JSContext, root: SvgNode, pairs: JSValueConst,
    images: ptr Table[int, Image], holder: JSValueConst, memo: ptr JsxMemo): SvgNode =
  ## What the prelude's __frameosPartial returned, [old number, element, ...],
  ## spliced into `root` one by one (jsxSplice); nil when it is no list or
  ## one of them cannot be.
  if JS_IsArray(ctx, pairs) == 0:
    return nil
  result = root
  let length = ctx.int32Of(ctx.prop(pairs, "length"))
  var k = 0
  while k + 1 < length and not result.isNil:
    let element = JS_GetPropertyUint32(ctx, pairs, (k + 1).uint32)
    let id = JS_GetPropertyUint32(ctx, pairs, k.uint32)
    result = jsxSplice(ctx, result, ctx.int32Of(id), element, images, holder, memo)
    JS_FreeValue(ctx, id)
    JS_FreeValue(ctx, element)
    k += 2

{.pop.}
