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
    tmpl: seq[SvgNode]  ## its nodes: what the next reading compares with
    built: seq[SvgNode] ## its nodes put together; empty with no component of its own (`nodesOf`)
    # Its template's nodes with a component under them, in order: each with
    # the node it was put together into, how many components are under it
    # and how many such nodes, so that one with none changed under it is
    # taken back as it was, not walked.
    joined: seq[Joined]
    kids: seq[int32]
    kidGens: seq[int32]
    gen: int32
    read: bool     ## read in this reading: put together again
    same: bool     ## the reading gave the nodes it had, the same objects
    # The pictures its nodes name by a ref, each with the ref's number (-1:
    # an object that is no picture's ref) and the picture it was then. The
    # app's table of pictures changes under the same ref, which no prop
    # says: it runs again at a whole reading where one of them is another
    # picture now, or none (`another`).
    pictures: seq[(int, Image)]

  JsxMemo* = object
    ## What an app's tree read (jsx_native.nim "The retained tree").
    sawScene*: bool ## a `<Scene>` or `<yield />` has been read: its UI's layout is searched for them
    sawUrl*: bool ## an `<img src="https://…">` has been read: its UI's layout is searched for them
    handlers*: int ## the handlers (onClick, ...) of the last UI read: they live in its interpreter
    refs*: bool ## a `ref={...}` has been read: the boxes the layout gives its nodes are set on them, and
                ## its effects wait for that (treeRefs, treeAfterLayout)
    effectsOwed*: bool ## the last reading left its effects to run once the layout is done
    # An app that keeps a tree (jsx_native.nim "The retained tree"): what
    # each of its components read, by the component's slot.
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
    memo: ptr JsxMemo
    volatile: bool      # the element read last names a picture by an image ref
    # The component whose output is read, its handlers so far (a JS array,
    # by the number their nodes say), and the components of its own found in it.
    tree: JSValue
    t: ptr FosTree      # the tree's own: its atoms, made once
    comp: ptr FosFiber
    fns: JSValue
    fnCount: int
    kids: seq[int32]
    pics: seq[(int, Image)] # the pictures the component's nodes name by a ref, so far (CompOut.pictures)
    failed: bool        # an exception is pending: the reading stops
    drawing: bool       # a drawing read once (frameos.draw, frameos.measure): no tree, components run where read, no handlers
    typeAtom, propsAtom, childrenAtom, lengthAtom: JSAtom # the names an element is read by: the tree's, or a drawing's own
    drawNames: array[2, JSAtom] # a drawing's: children and look, which its elements' hash leaves out (treeProps)
    unhashed: bool # a drawing read against none: its elements not hashed (nothing to know them again by)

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

proc imageOf(r: JsxReader, v: JSValueConst, number: var int): Image =
  ## The picture an image ref names: what `frameos.loadAssetImage` returns,
  ## or `frameos.fetchImage`'s result holding one as `image`. `number`: the
  ## ref's, -1 for what is no picture's ref.
  let
    ctx = r.ctx
    inner = ctx.prop(v, "image")
    target = if jsIsObject(inner): inner else: v
  var kind: string
  number = -1
  if ctx.stringProp(target, "__frameosType", kind) and kind == "imageRef" and not r.images.isNil:
    let id = ctx.prop(target, "id")
    number = ctx.int32Of(id)
    result = r.images[].getOrDefault(number, nil)
    JS_FreeValue(ctx, id)
  JS_FreeValue(ctx, inner)

proc handlerAttr(r: var JsxReader, name: string, value: JSValueConst, nth: int, attrs: var seq[(string, string)]) =
  ## `onClick={() => ...}` as its node's attribute. The function stays in the
  ## app's context and the node says which: a block of its component's
  ## handlers times 32 and which of those (jsx_native.nim
  ## frameos_tree_handler), which no render changes. A drawing has none.
  if name.len > 2 and name[0] == 'o' and name[1] == 'n' and name[2] in {'A' .. 'Z'} and not r.drawing:
    let b = treeBlock(r.ctx, r.tree, r.comp, r.fnCount.cint).int
    if b >= 0:
      if jsIsUndefined(r.fns):
        r.fns = JS_NewArray(r.ctx)
      discard JS_SetPropertyUint32(r.ctx, r.fns, r.fnCount.uint32, JS_DupValue(r.ctx, value))
      attrs.add((attrName(name), $(b * 32 + r.fnCount mod 32)))
      inc r.fnCount

proc refAttr(r: var JsxReader, value: JSValueConst, attrs: var seq[(string, string)]) =
  ## `ref={r}` as its node's attribute: the ref (useRef's object or a
  ## function) kept with the component's handlers, the node saying which
  ## (handlerAttr's numbers). The layout's box for the node is set on it once
  ## the layout is done (treeRefs). A drawing has none.
  if r.drawing:
    return
  let b = treeBlock(r.ctx, r.tree, r.comp, r.fnCount.cint).int
  if b >= 0:
    if jsIsUndefined(r.fns):
      r.fns = JS_NewArray(r.ctx)
    discard JS_SetPropertyUint32(r.ctx, r.fns, r.fnCount.uint32, JS_DupValue(r.ctx, value))
    attrs.add(("ref", $(b * 32 + r.fnCount mod 32)))
    inc r.fnCount
    if not r.memo.isNil:
      r.memo.refs = true

proc element(r: var JsxReader, node: var SvgNode, props: JSValueConst): string =
  ## What the element with `props` says, read into `node` (its tag is set):
  ## its attributes, its picture and its handlers; its children are the
  ## reader's (readValue). Its `look`, for `dressed`.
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
        continue
      let value = JS_GetProperty(ctx, props, tab[i].atom)
      let isFunction = JS_IsFunction(ctx, value) != 0
      if name == "ref":
        if jsIsObject(value):
          r.refAttr(value, node.attrs)
      elif name in ["src", "href"] and jsIsObject(value) and not isFunction:
        var number: int
        node.image = r.imageOf(value, number)
        r.volatile = true
        if not r.drawing:
          r.pics.add((number, node.image))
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

const
  KidTag = "\x01" ## a template's placeholder: a component of its own stands there
  KidMark = 3'u64 ## a placeholder's mark: no element's (theirs are FNV hashes)

var kidPlace {.threadvar.}: SvgNode
  ## The one placeholder every template holds where a component of its own
  ## stands: it says nothing but that (putTogether finds the component by
  ## its turn in `kids`), so no component instance pays a node for it.

proc kidPlaceholder(): SvgNode =
  if kidPlace.isNil:
    kidPlace = SvgNode(tag: KidTag)
    kidPlace.mark = KidMark
  kidPlace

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

template nodesOf(o: CompOut): seq[SvgNode] =
  ## A component's nodes put together: with no component of its own, its
  ## template's (no second list of them).
  (if o.kids.len == 0: o.tmpl else: o.built)

proc sameAs(a: seq[SvgNode], b: seq[SvgNode]): bool =
  ## Whether two lists hold the very same nodes.
  if a.len != b.len:
    return false
  for i in 0 ..< a.len:
    if a[i] != b[i]:
      return false
  true

type Kids = ptr seq[SvgNode] ## a list of nodes read last time, nil for none

proc nearby(old: Kids, at: int, n: SvgNode): SvgNode =
  ## The node of `old` at `at`, else the nearest within three places, that
  ## says what `n` says (its tag, attributes, text and picture; for a text or
  ## a placeholder, no children): a child put in or taken out before it moves
  ## it, as a hole in React's list keeps it. nil for none.
  if old.isNil:
    return nil
  for d in [0, 1, -1, 2, -2, 3, -3]:
    let j = at + d
    if j >= 0 and j < old[].len:
      let o = old[][j]
      if o.tag == n.tag and o.text == n.text and o.image == n.image and o.attrs == n.attrs and
          (n.tag.len > 0 and n.tag != KidTag or o.children.len == 0):
        return o
  nil

proc marked(old: Kids, at: int, mark: uint64): SvgNode =
  ## The node of `old` at `at`, else the nearest within three places, whose
  ## element said what `mark` says (its tag and props hashed). nil for none.
  if old.isNil:
    return nil
  for d in [0, 1, -1, 2, -2, 3, -3]:
    let j = at + d
    if j >= 0 and j < old[].len and old[][j].mark == mark:
      return old[][j]
  nil

proc kidsOf(n: SvgNode): Kids {.inline.} =
  if n.isNil: nil else: addr n.children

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
  look = r.element(result, props)

proc readComp(r: var JsxReader, f: ptr FosFiber, value: JSValueConst, depth: int)
proc flush(r: var JsxReader, f: ptr FosFiber, depth: int): int

proc readValue(r: var JsxReader, v: JSValueConst, old: Kids, into: var seq[SvgNode],
    list: uint64, index: int, depth: int) =
  ## `v`, what stands at `index` of the list `list` of the output of the
  ## component being read, as nodes appended to `into`: a node of `old`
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
    if not old.isNil and at < old[].len:
      let o = old[][at]
      if o.tag.len == 0 and o.text == text and o.children.len == 0:
        into.add o
        return
    let n = SvgNode(text: text)
    let near = old.nearby(at, n)
    into.add(if near.isNil: n else: near)
    return
  if JS_IsArray(ctx, v) != 0:
    let place = mixPlace(list, index.uint64 + 1)
    let length = JS_GetProperty(ctx, v, r.lengthAtom)
    for i in 0 ..< ctx.int32Of(length):
      let item = JS_GetPropertyUint32(ctx, v, i.uint32)
      r.readValue(item, old, into, place, i, depth + 1)
      JS_FreeValue(ctx, item)
      if r.failed:
        break
    JS_FreeValue(ctx, length)
    return
  let
    kind = JS_GetProperty(ctx, v, r.typeAtom)
    props = JS_GetProperty(ctx, v, r.propsAtom)
  if not jsIsObject(props):
    discard
  elif JS_IsFunction(ctx, kind) != 0 and r.drawing:
    # A component in a drawing: run here, as the factory runs every other
    # app's. It has no place to keep hooks in, and what throws draws nothing.
    let up = treePause()
    var arg = JS_DupValue(ctx, props)
    let made = JS_Call(ctx, kind, jsUndefined(ctx), 1, addr arg)
    treeLeave(up)
    JS_FreeValue(ctx, arg)
    if JS_IsException(made) != 0:
      JS_FreeValue(ctx, JS_GetException(ctx))
    else:
      dec r.nodes
      r.readValue(made, old, into, list, index, depth)
    JS_FreeValue(ctx, made)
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
      into.add kidPlaceholder()
  elif jsIsString(kind):
    # An element: its tag and props hashed (treeProps, in C) and taken for
    # the node nearby that said the same, which keeps its attributes; read
    # in full (element()) where none did. Its children are read against
    # that node's, else those of the one at its place. One a theme dresses
    # (`look`) is known by its mark and the theme's number, its children by
    # the element's own node inside the boxes (`within`).
    let start = r.fnCount
    var count = start.int32
    var mark = if r.unhashed: 0'u64 else: treeProps(ctx, r.tree, r.comp, kind, props, r.fns, count,
      if r.drawing: addr r.drawNames[0] else: nil)
    let themed = (mark and 2) != 0
    if themed:
      mark = mixPlace(mark, r.memo.themeGen) or 3
    var near = if mark == 0: nil else: old.marked(at, mark)
    var inside = if themed and not near.isNil: near.within(mark xor 4) else: near
    var n: SvgNode = nil
    var look = ""
    if near.isNil:
      n = r.readFull(kind, props, depth, start, look)
      if r.volatile:
        mark = 0
      elif not themed:
        n.mark = mark
      near = old.nearby(at, n)
      if near.isNil and not old.isNil and at < old[].len and old[][at].tag == n.tag:
        near = old[][at]
      inside = near
    else:
      r.fnCount = count.int
    var children: seq[SvgNode]
    if (if n.isNil: inside.tag else: n.tag) != "Scene":
      let inner = JS_GetProperty(ctx, props, r.childrenAtom)
      r.readValue(inner, inside.kidsOf, children, mixPlace(list, index.uint64 + 1), 0, depth + 1)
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
      if near.mark == 0 and mark != 0 and r.drawing:
        # A drawing's node from a reading with nothing to hash for (its
        # first): known by its hash from now on.
        near.mark = mark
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
  var
    savedKids = move(r.kids)
    savedPics = move(r.pics)
  r.comp = f
  # Its handlers go into the list it had, written over where they stand
  # (treeSetHandlers cuts what is past them): no new list a run.
  r.fns = JS_DupValue(r.ctx, f.fns)
  r.fnCount = 0
  r.kids = @[]
  r.pics = @[]
  treeChildrenBegin(f)
  # (Moved out: a component read under this one can grow the slots.)
  var old = move(r.memo.outs[slot].tmpl)
  var nodes: seq[SvgNode]
  r.readValue(value, addr old, nodes, 0, 0, depth)
  template o: untyped = r.memo.outs[slot]
  if r.failed:
    o.tmpl = move(old)
    JS_FreeValue(r.ctx, r.fns)
  else:
    treeChildrenEnd(r.ctx, r.tree, f)
    treeSetHandlers(r.ctx, r.tree, f, r.fns, r.fnCount.cint)
    o.same = old.sameAs(nodes)
    o.tmpl = move(nodes)
    o.kids = move(r.kids)
    o.pictures = move(r.pics)
    o.read = true
  r.comp = savedComp
  r.fns = savedFns
  r.fnCount = savedCount
  r.pics = move(savedPics)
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
        let ko = addr r.memo.outs[o.kids[p.k]]
        if ko.kids.len == 0: result.add ko.tmpl
        else: result.add ko.built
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
  if o.kids.len > 0:
    var p: Joining
    var built = r.putTogether(o.tmpl, o, read, p)
    o.joined = move(p.joined)
    o.kidGens.setLen(o.kids.len)
    for i in 0 ..< o.kids.len:
      o.kidGens[i] = r.memo.outs[o.kids[i]].gen
    if o.gen == 0 or not o.built.sameAs(built):
      o.built = move(built)
      inc o.gen
  else:
    # No component of its own: its nodes are its template's (nodesOf).
    o.joined.setLen(0)
    o.kidGens.setLen(0)
    o.built.setLen(0)
    if o.gen == 0 or not o.same:
      inc o.gen

proc settle(r: var JsxReader, t: ptr FosTree): int =
  ## What the reading marked, run until nothing is (eight rounds at most: a
  ## component that sets its state at every run is left as it is).
  for pass in 0 ..< 8:
    if result != 0 or (t.root.flags and FosDirtyBelow) == 0:
      break
    result = r.flush(t.root, 0)

proc jsxDrawing*(ctx: ptr JSContext, v: JSValueConst, images: ptr Table[int, Image], old: SvgNode = nil): SvgNode =
  ## The JSX element `v` read once as a drawing (`frameos.draw`,
  ## `frameos.measure`, an `<svg>` get() returned) by the tree's reader with
  ## no tree: its components run where they stand, its handlers mean nothing,
  ## nothing of it is kept. `old`: the drawing read last time, whose nodes
  ## are taken again where an element says what it said there (its tag and
  ## props hashed), so pixie knows them for the elements it parsed them into
  ## (parseSvg's `previous`). Never changed after: a node it hands out may
  ## be one of `old`'s.
  var r = JsxReader(ctx: ctx, images: images, drawing: true, tree: jsUndefined(ctx), fns: jsUndefined(ctx),
    typeAtom: JS_NewAtom(ctx, "type"), propsAtom: JS_NewAtom(ctx, "props"),
    childrenAtom: JS_NewAtom(ctx, "children"), lengthAtom: JS_NewAtom(ctx, "length"))
  r.drawNames = [r.childrenAtom, JS_NewAtom(ctx, "look")]
  r.unhashed = old.isNil
  var
    nodes: seq[SvgNode]
    olds = if old.isNil: newSeq[SvgNode]() else: @[old]
  let oldKids: Kids = if old.isNil: nil else: addr olds
  r.readValue(v, oldKids, nodes, 0, 0, 0)
  for atom in [r.typeAtom, r.propsAtom, r.childrenAtom, r.lengthAtom, r.drawNames[1]]:
    JS_FreeAtom(ctx, atom)
  if nodes.len > 0: nodes[0] else: SvgNode(tag: "svg")

proc treeDrawn*(memo: ptr JsxMemo) =
  ## get() returned a drawing (`<svg>`) where it may have returned a UI
  ## before: that UI's nodes go (get()'s output is the first slot a tree's
  ## reading takes); its components' state stays get()'s.
  if memo.outs.len > 0:
    memo.outs[0].tmpl.setLen(0)
    memo.outs[0].built.setLen(0)
    memo.outs[0].joined.setLen(0)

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

proc another(o: CompOut, images: ptr Table[int, Image]): bool =
  ## Whether a picture the component's nodes name by a ref is another one
  ## now, or gone (one fetched without `keep` is, after its render), or what
  ## they name is no picture's ref (a video's: as before, every time).
  for i in 0 ..< o.pictures.len:
    let number = o.pictures[i][0]
    if number < 0 or (if images.isNil: nil else: images[].getOrDefault(number, nil)) != o.pictures[i][1]:
      return true

proc markAgain(memo: ptr JsxMemo, f: ptr FosFiber, all: bool, images: ptr Table[int, Image]) =
  ## The components to run at a whole reading: those whose output names a
  ## picture by its ref that is another picture since, every one with `all`.
  ## (Each ran at every whole reading before, the picture the same or not:
  ## twenty cards with a photo were 20 ms of every frame on an ESP32-S3, a
  ## wall of tiles 12, 2027-01-02.)
  var c = f.child
  while not c.isNil:
    if all or (c.slot >= 0 and c.slot < memo.outs.len.int32 and memo.outs[c.slot].another(images)):
      treeMark(c)
    markAgain(memo, c, all, images)
    c = c.sibling

proc runEffects(r: var JsxReader, t: ptr FosTree, state: int, byEffect: var bool): int =
  ## The effects due, and what they mark run, a few times over: the state
  ## the reading is in then (settle's).
  result = state
  for pass in 0 ..< 8:
    if result != 0:
      break
    var ran: cint = 0
    if treeEffects(r.ctx, r.tree, ran) < 0:
      result = -1
      break
    if ran == 0 and (t.root.flags and FosDirtyBelow) == 0:
      break
    result = r.settle(t)
    if result == 1:
      byEffect = true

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
  let other = memo.serial != t.serial
  if other:
    # Another tree (the interpreter was made anew): none of these are its,
    # and what components it has (scene code put it here) all run again.
    if not whole:
      return 1
    treeAdopt(t)
    memo.serial = t.serial
    memo.outs.setLen(0)
    memo.spare.setLen(0)
    memo.refs = false
  else:
    for i in 0 ..< t.ndead.int:
      let slot = t.dead[i]
      if slot >= 0 and slot < memo.outs.len.int32:
        memo.outs[slot] = CompOut()
        memo.spare.add slot
  t.ndead = 0
  if not treeBegin(ctx, tree):
    return -1
  var r = JsxReader(ctx: ctx, images: images, memo: memo, tree: tree, t: t, fns: jsUndefined(ctx),
    typeAtom: t.typeAtom, propsAtom: t.propsAtom, childrenAtom: t.childrenAtom, lengthAtom: t.lengthAtom)
  var state = 0
  if whole:
    markAgain(memo, t.root, rethemed or other, images)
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
  # panel), and what that runs has its effects too, a few times over. A tree
  # with refs runs them once the layout has given its nodes their boxes
  # (treeAfterLayout), as React runs them after its commit.
  var byEffect = false
  memo.effectsOwed = memo.refs and state == 0
  if not memo.effectsOwed:
    state = r.runEffects(t, state, byEffect)
  # get() set its own state as it ran: its next run's; an effect set it: get()
  # runs again before this render draws (2).
  if whole and state == 1:
    state = if byEffect: 2 else: 0
  if state < 0:
    discard treeBroken(tree, 1)
  treeEnd(tree)
  if state in [0, 2]:
    r.assemble(t.root)
    let built = if t.root.slot >= 0: memo.outs[t.root.slot].nodesOf else: @[]
    root = if built.len == 0: SvgNode(tag: "svg") else: built[0]
  memo.handlers = t.handlers.int
  state

proc treeAfterLayout*(ctx: ptr JSContext, tree: JSValueConst, images: ptr Table[int, Image],
    memo: ptr JsxMemo, root: var SvgNode): int =
  ## The effects a reading of a tree with refs left (memo.effectsOwed), run
  ## now that the layout has set the refs, and what they mark run and read:
  ## 0 nothing changed, 3 the nodes changed (`root` holds them: the layout
  ## lays them out again before anything is drawn), 2 get() is to run again
  ## (an effect set its state), -1 a component threw (its exception pending).
  if not memo.effectsOwed:
    return 0
  memo.effectsOwed = false
  let t = treeOf(tree)
  if t.isNil or memo.serial != t.serial:
    return 0
  if not treeBegin(ctx, tree):
    return -1
  var r = JsxReader(ctx: ctx, images: images, memo: memo, tree: tree, t: t, fns: jsUndefined(ctx),
    typeAtom: t.typeAtom, propsAtom: t.propsAtom, childrenAtom: t.childrenAtom, lengthAtom: t.lengthAtom)
  let slot = t.root.slot
  let before = if slot >= 0 and slot < memo.outs.len.int32: memo.outs[slot].gen else: -1'i32
  var byEffect = false
  var state = r.runEffects(t, 0, byEffect)
  if state == 1:
    state = 2
  if state < 0:
    discard treeBroken(tree, 1)
  treeEnd(tree)
  if state == 0:
    r.assemble(t.root)
    let after = if slot >= 0 and slot < memo.outs.len.int32: memo.outs[slot].gen else: -1'i32
    if after != before:
      let built = memo.outs[slot].nodesOf
      root = if built.len == 0: SvgNode(tag: "svg") else: built[0]
      state = 3
  memo.handlers = t.handlers.int
  state
