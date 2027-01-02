import std/[base64, json, strutils, unittest]
import pixie
import pixie/fileformats/svg

import frameos/js_runtime/app_runtime
import frameos/js_runtime/burrito
import frameos/types
import frameos/values
import frameos/ui/events

# The retained tree (docs/jsx-ui.md "The retained tree"): an app whose
# config.json says "jsx": "tree" keeps what it rendered. Its components run
# where they stand, keep state (the hooks), and run again alone; a node whose
# element says what it said is the same object the next render.

var logged: seq[string]

proc testLogger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    logged.add $payload
  logger.enable = proc() =
    logger.enabled = true
  logger.disable = proc() =
    logger.enabled = false
  logger

type Ui = object
  runtime: JsAppRuntime
  owner: AppRoot
  scene: FrameScene

proc newUi(source: string, id: string, width = 200, height = 100): Ui =
  let config = FrameConfig(width: width, height: height, rotate: 0, scalingMode: "cover", debug: true,
    saveAssets: %*false, assetsPath: "/tmp")
  result.scene = FrameScene(id: id.SceneId, frameConfig: config, state: %*{}, logger: testLogger(config),
    refreshInterval: 3600)
  result.owner = AppRoot(nodeId: 1.NodeId, nodeName: "ui", scene: result.scene, frameConfig: config)
  result.runtime = newJsAppRuntime(category = "data", outputType = "image", source = source,
    sourceName = "app.tsx")

proc context(ui: Ui): ExecutionContext =
  ExecutionContext(scene: ui.scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0,
    loopKey: ".", nextSleep: -1, decodeTargetNodeId: 1.NodeId)

proc render(ui: Ui): Image =
  ui.runtime.get(ui.owner, %*{}, ui.context).asImage()

proc report(ui: Ui): JsonNode =
  ## What the app's `globalThis.report()` returns: the tests' look inside.
  parseJson(ui.runtime.callAppGlobalForText(ui.owner, %*{}, ui.context, "report"))

proc at(x, y: int): JsonNode =
  %*{"x": x, "y": y, "pointerId": 0, "pointerType": "mouse"}

proc tap(ui: Ui, x, y: int): bool =
  dispatchUiEvent(ui.scene.id.string, "tap", at(x, y))

proc find(n: SvgNode, class: string): SvgNode =
  ## The first node under `n` whose class has `class` in it.
  if n.isNil:
    return nil
  for (name, value) in n.attrs:
    if name == "class" and class in value:
      return n
  for child in n.children:
    result = find(child, class)
    if not result.isNil:
      return

proc dump(n: SvgNode, depth = 0): string =
  ## The node tree as text: what two readings of one UI must agree on.
  if n.isNil:
    return "nil\n"
  result = repeat("  ", depth) & "<" & n.tag
  for (name, value) in n.attrs:
    if name.startsWith("on"):
      result.add " " & name # a handler's number is its reading's own
    else:
      result.add " " & name & "=" & value.escape
  result.add ">"
  if n.text.len > 0:
    result.add " " & n.text.escape
  result.add "\n"
  for child in n.children:
    result.add dump(child, depth + 1)

proc differing(a, b: Image): int =
  ## How many pixels two pictures of one size differ in; -1 for two sizes.
  if a.width != b.width or a.height != b.height:
    return -1
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      if a[x, y] != b[x, y]:
        inc result

const
  red = rgbx(0xef, 0x44, 0x44, 255)
  green = rgbx(0x22, 0xc5, 0x5e, 255)
  blue = rgbx(0x3b, 0x82, 0xf6, 255)

suite "the retained tree":
  test "a component keeps state, and setting it runs that component alone":
    let ui = newUi("""
      const runs = { app: 0, left: 0, right: 0 }
      globalThis.report = () => JSON.stringify(runs)
      function Toggle({ name }) {
        runs[name]++
        const [on, setOn] = useState(false)
        return <div className={`w-20 h-10 box-${name} ${on ? 'bg-green-500' : 'bg-red-500'}`} onClick={() => setOn(!on)} />
      }
      export function get(app) {
        runs.app++
        return (
          <div className="flex bg-white">
            <Toggle name="left" />
            <Toggle name="right" />
          </div>
        )
      }
    """, "tests/tree-state")
    var image = ui.render()
    check image[10, 5] == red
    check image[90, 5] == red
    check ui.report() == %*{"app": 1, "left": 1, "right": 1}
    let before = ui.runtime.lastJsxForTests()
    check ui.tap(90, 5)
    image = ui.render()
    check image[10, 5] == red
    check image[90, 5] == green
    # Only the component whose state was set ran: no get(), not its sibling.
    check ui.report() == %*{"app": 1, "left": 1, "right": 2}
    # And only its node is another: the sibling's is the object it was.
    let after = ui.runtime.lastJsxForTests()
    check after != before
    check find(after, "box-left") == find(before, "box-left")
    check find(after, "box-right") != find(before, "box-right")
    check ui.tap(10, 5)
    check ui.tap(90, 5)
    image = ui.render()
    check image[10, 5] == green
    check image[90, 5] == red
    check ui.report() == %*{"app": 1, "left": 2, "right": 3}

  test "a whole get() keeps the components' state and the nodes that say what they said":
    let ui = newUi("""
      let label = 'a'
      function Count() {
        const [n, setN] = useState(0)
        return <div className={`w-20 h-10 count ${n % 2 ? 'bg-green-500' : 'bg-red-500'}`} onClick={() => setN(n + 1)} />
      }
      export function get(app) {
        return (
          <div className="flex bg-white">
            <Count />
            <div className="w-20 h-10 bg-blue-500 still" onClick={() => { label = label + 'b' }}><span className="text-xs">static</span></div>
            <span className="text-xs label">{label}</span>
          </div>
        )
      }
    """, "tests/tree-whole")
    discard ui.render()
    check ui.tap(10, 5) # the component's own state
    check ui.render()[10, 5] == green
    let before = ui.runtime.lastJsxForTests()
    check ui.tap(90, 5) # a handler that sets no state: a whole get()
    let image = ui.render()
    check image[10, 5] == green # the count is kept through get()
    let after = ui.runtime.lastJsxForTests()
    check find(after, "count") == find(before, "count")
    check find(after, "still") == find(before, "still") # a new arrow function is no new node
    check find(after, "label") != find(before, "label")
    check find(after, "label").children[0].text == "ab"
    # The handler found is the one the element has now.
    check ui.tap(90, 5)
    discard ui.render()
    check find(ui.runtime.lastJsxForTests(), "label").children[0].text == "abb"

  test "a component that ran changes only the nodes on its way up, and one that said the same none above it":
    let ui = newUi("""
      let quiet = null
      function Tile({ name }) {
        const [n, setN] = useState(0)
        return <div className={`w-10 h-10 tile-${name} ${n % 2 ? 'bg-green-500' : 'bg-red-500'}`} onClick={() => setN(n + 1)} />
      }
      function Same() {
        // Runs again when its state is set, and says what it said.
        const [n, setN] = useState(0)
        quiet = () => setN((v) => v + 1)
        return <div className="w-10 h-10 bg-blue-500 same" onClick={() => quiet()} />
      }
      export function get(app) {
        return (
          <div className="flex bg-white">
            <div className="flex left"><Tile name="a" /></div>
            <div className="flex right"><Tile name="b" /><Same /></div>
          </div>
        )
      }
    """, "tests/tree-paths")
    discard ui.render()
    let first = ui.runtime.lastJsxForTests()
    check ui.tap(5, 5) # a
    check ui.render()[5, 5] == green
    let second = ui.runtime.lastJsxForTests()
    check second != first # the way up to a is new
    check find(second, "left") != find(first, "left")
    check find(second, "tile-a") != find(first, "tile-a")
    check find(second, "right") == find(first, "right") # b and its neighbour did not run
    check find(second, "tile-b") == find(first, "tile-b")
    # b keeps the handler number it had: its component did not run.
    check find(second, "tile-b").attrs == find(first, "tile-b").attrs
    check ui.tap(45, 5) # b
    check ui.render()[45, 5] == green
    let third = ui.runtime.lastJsxForTests()
    check find(third, "left") == find(second, "left")
    check find(third, "right") != find(second, "right")
    # A component that ran and said what it said changes nothing above it.
    check ui.tap(85, 5)
    discard ui.render()
    check ui.runtime.lastJsxForTests() == third

  test "get() is a component too: its hooks keep state":
    let ui = newUi("""
      export function get(app) {
        const [n, setN] = useState(() => 1)
        const ref = useRef(0)
        ref.current++
        return <div className={`w-20 h-10 ${n % 2 ? 'bg-red-500' : 'bg-green-500'}`} onClick={() => setN((v) => v + 1)}>
          <span className="text-xs runs">{ref.current}</span>
        </div>
      }
    """, "tests/tree-root")
    check ui.render()[10, 5] == red
    check ui.tap(10, 5)
    check ui.render()[10, 5] == green
    check find(ui.runtime.lastJsxForTests(), "runs").children[0].text == "2"

  test "children are matched by key: state follows its key when the list is reordered":
    let ui = newUi("""
      let order = ['a', 'b', 'c']
      const runs = {}
      globalThis.report = () => JSON.stringify(runs)
      function Row({ id }) {
        runs[id] = (runs[id] || 0) + 1
        const [on, setOn] = useState(false)
        return <div className={`w-10 h-10 row-${id} ${on ? 'bg-green-500' : 'bg-red-500'}`} onClick={() => setOn(true)} />
      }
      export function get(app) {
        return (
          <div className="flex bg-white">
            {order.map((id) => <Row key={id} id={id} />)}
            <div className="w-10 h-10 bg-blue-500" onClick={() => { order = [order[2], order[0], order[1]] }} />
          </div>
        )
      }
    """, "tests/tree-keys")
    var image = ui.render()
    check ui.tap(20, 5) # row a
    image = ui.render()
    check image[20, 5] == green
    check image[60, 5] == red
    let before = ui.runtime.lastJsxForTests()
    check ui.tap(140, 5) # c, a, b
    image = ui.render()
    check image[20, 5] == red
    check image[60, 5] == green # a's state went with a
    check image[100, 5] == red
    let after = ui.runtime.lastJsxForTests()
    check find(after, "row-a") == find(before, "row-a")
    check find(after, "row-c") == find(before, "row-c")
    check after.children[0] == find(after, "row-c")

  test "a child that goes takes its state with it, and its setter does nothing after":
    let ui = newUi("""
      let shown = true
      let kept = null
      function Box() {
        const [on, setOn] = useState(false)
        kept = setOn
        return <div className={`w-10 h-10 ${on ? 'bg-green-500' : 'bg-red-500'}`} onClick={() => setOn(true)} />
      }
      export function get(app) {
        return (
          <div className="flex bg-white">
            {shown ? <Box /> : null}
            <div className="w-10 h-10 bg-blue-500" onClick={() => { shown = !shown; if (kept) kept(true) }} />
          </div>
        )
      }
    """, "tests/tree-unmount")
    var image = ui.render()
    check ui.tap(20, 5)
    image = ui.render()
    check image[20, 5] == green
    check image[60, 5] == blue
    check ui.tap(60, 5) # gone: the second box is first now
    image = ui.render()
    check image[20, 5] == blue
    check ui.tap(20, 5) # back, as new: no state of before
    image = ui.render()
    check image[20, 5] == red
    check image[60, 5] == blue

  test "memo() is the comparison: equal props, and the component does not run":
    let ui = newUi("""
      let other = 0
      const runs = { plain: 0, memo: 0 }
      globalThis.report = () => JSON.stringify(runs)
      const Plain = ({ n }) => { runs.plain++; return <div className="w-10 h-10 bg-red-500" /> }
      const Kept = memo(({ n }) => { runs.memo++; return <div className="w-10 h-10 bg-green-500" /> })
      export function get(app) {
        return (
          <div className="flex bg-white" onClick={() => { other++ }}>
            <Plain n={1} />
            <Kept n={1} />
            <Kept n={other} />
          </div>
        )
      }
    """, "tests/tree-memo")
    discard ui.render()
    check ui.report() == %*{"plain": 1, "memo": 2}
    check ui.tap(20, 5)
    discard ui.render()
    # A parent that ran again runs its children again, as in React; a memo()'d
    # one only for new props.
    check ui.report() == %*{"plain": 2, "memo": 3}

  test "a signal read by a component runs that component, with no memo() around it":
    let ui = newUi("""
      const lit = signal(false)
      const runs = { app: 0, lamp: 0, other: 0 }
      globalThis.report = () => JSON.stringify(runs)
      function Lamp() {
        runs.lamp++
        return <div className={`w-10 h-10 ${lit.value ? 'bg-green-500' : 'bg-red-500'}`} />
      }
      function Other() {
        runs.other++
        return <div className="w-10 h-10 bg-blue-500" onClick={() => { lit.value = !lit.value }} />
      }
      export function get(app) {
        runs.app++
        return <div className="flex bg-white"><Lamp /><Other /></div>
      }
    """, "tests/tree-signal")
    check ui.render()[20, 5] == red
    check ui.tap(60, 5)
    check ui.render()[20, 5] == green
    check ui.report() == %*{"app": 1, "lamp": 2, "other": 1}
    check ui.tap(60, 5)
    check ui.render()[20, 5] == red
    check ui.report() == %*{"app": 1, "lamp": 3, "other": 1}

  test "useMemo, useCallback and useReducer":
    let ui = newUi("""
      const made = { memo: 0 }
      globalThis.report = () => JSON.stringify(made)
      let sameCallback = true
      let last = null
      function Counter() {
        const [state, dispatch] = useReducer((s, a) => a === 'add' ? { n: s.n + 1 } : s, 0, (n) => ({ n }))
        const even = useMemo(() => { made.memo++; return state.n % 2 === 0 }, [state.n % 2])
        const cb = useCallback(() => dispatch('add'), [])
        if (last && last !== cb) sameCallback = false
        last = cb
        made.same = sameCallback
        made.n = state.n
        return <div className={`w-10 h-10 ${even ? 'bg-red-500' : 'bg-green-500'}`} onClick={cb} />
      }
      export function get(app) {
        return <div className="flex bg-white"><Counter /><div className="w-10 h-10 bg-blue-500" onClick={() => {}} /></div>
      }
    """, "tests/tree-hooks")
    check ui.render()[20, 5] == red
    check ui.tap(20, 5)
    check ui.render()[20, 5] == green
    check ui.tap(60, 5) # a whole get(): the memo's deps are what they were
    discard ui.render()
    check ui.report() == %*{"memo": 2, "same": true, "n": 1}

  test "text and elements change in place; a conditional child keeps its neighbours":
    let ui = newUi("""
      let step = 0
      export function get(app) {
        return (
          <div className="flex bg-white" onClick={() => { step++ }}>
            {step === 1 ? <div className="w-10 h-10 bg-green-500 extra" /> : null}
            <div className="w-10 h-10 bg-red-500 stays" />
            <span className="text-xs word">{step === 2 ? 'two' : 'one'}</span>
          </div>
        )
      }
    """, "tests/tree-place")
    var image = ui.render()
    check image[20, 5] == red
    let first = ui.runtime.lastJsxForTests()
    check ui.tap(20, 5)
    image = ui.render()
    check image[20, 5] == green
    check image[60, 5] == red
    let second = ui.runtime.lastJsxForTests()
    check find(second, "stays") == find(first, "stays")
    check find(second, "word") == find(first, "word")
    check ui.tap(20, 5)
    image = ui.render()
    check image[20, 5] == red
    let third = ui.runtime.lastJsxForTests()
    check find(third, "extra").isNil
    check find(third, "stays") == find(first, "stays")
    check find(third, "word") != find(first, "word")
    check find(third, "word").children[0].text == "two"

  test "a component that throws fails the node, and the next render starts over":
    let ui = newUi("""
      let bad = false
      function Box() {
        const [n] = useState(0)
        if (bad) throw new Error('no box today')
        return <div className="w-10 h-10 bg-red-500" onClick={() => { bad = !bad }} />
      }
      export function get(app) {
        return <div className="flex bg-white"><Box /><div className="w-10 h-10 bg-blue-500" onClick={() => { bad = false }} /></div>
      }
    """, "tests/tree-throw")
    check ui.render()[20, 5] == red
    check ui.tap(20, 5)
    logged.setLen(0)
    expect JsAppError:
      discard ui.render()
    check logged.join("\n").contains("no box today")
    check ui.tap(60, 5)
    check ui.render()[20, 5] == red

  test "an <svg> an app returns is drawn as ever, its components run on the spot":
    let ui = newUi("""
      const Dot = ({ x }) => <circle cx={x} cy="50" r="20" fill="#22c55e" />
      export function get(app) {
        return <svg width="200" height="100" viewBox="0 0 200 100"><rect width="200" height="100" fill="#ef4444" /><Dot x={100} /></svg>
      }
    """, "tests/tree-svg")
    let image = ui.render()
    check image[20, 5] == red
    check image[100, 50] == green

  test "a state set outside a handler asks for one render, of its component alone":
    let ui = newUi("""
      const runs = { app: 0, box: 0 }
      let set = null
      globalThis.report = () => JSON.stringify(runs)
      globalThis.poke = () => { set(true); set(true); return 'ok' }
      function Box() {
        runs.box++
        const [on, setOn] = useState(false)
        set = setOn
        return <div className={`w-10 h-10 ${on ? 'bg-green-500' : 'bg-red-500'}`} />
      }
      export function get(app) {
        runs.app++
        return <div className="flex bg-white"><Box /></div>
      }
    """, "tests/tree-wake")
    check ui.render()[20, 5] == red
    let target = uiTarget("tests/tree-wake", 1, create = false)
    check not target.partial
    check ui.runtime.callAppGlobalForText(ui.owner, %*{}, ui.context, "poke") == "ok"
    check target.partial # what a timer or an answer sets is drawn
    check ui.render()[20, 5] == green
    check ui.report() == %*{"app": 1, "box": 2}

  test "what a component returns: nothing, text, a list, another component":
    let ui = newUi("""
      let step = 0
      const Nothing = () => null
      const Word = () => 'word'
      const Many = ({ n }) => [<div key="a" className="w-10 h-10 bg-red-500 many" />, n > 0 ? <div key="b" className="w-10 h-10 bg-green-500" /> : false]
      const Inner = ({ n }) => { const [seen] = useState(n); return <div className={`w-10 h-10 inner ${seen === 0 ? 'bg-blue-500' : 'bg-red-500'}`} /> }
      const Outer = ({ n }) => <Inner n={n} />
      export function get(app) {
        return (
          <div className="flex bg-white" onClick={() => { step++ }}>
            <Nothing />
            <Many n={step} />
            <Outer n={step} />
            <span className="text-xs"><Word />{step}{true}{undefined}</span>
          </div>
        )
      }
    """, "tests/tree-returns")
    var image = ui.render()
    check image[20, 5] == red
    check image[60, 5] == blue
    let before = ui.runtime.lastJsxForTests()
    check ui.tap(20, 5)
    image = ui.render()
    check image[20, 5] == red
    check image[60, 5] == green
    check image[100, 5] == blue # the state Inner took at first is kept
    let after = ui.runtime.lastJsxForTests()
    check find(after, "many") == find(before, "many")
    check find(after, "inner") == find(before, "inner")
    check dump(after).contains("\"word\"")

  test "another component in the same place starts with no state":
    let ui = newUi("""
      let other = false
      const A = () => { const [on, setOn] = useState(false); return <div className={`w-10 h-10 ${on ? 'bg-green-500' : 'bg-red-500'}`} onClick={() => setOn(true)} /> }
      const B = () => { const [on, setOn] = useState(false); return <div className={`w-10 h-10 ${on ? 'bg-green-500' : 'bg-blue-500'}`} onClick={() => setOn(true)} /> }
      export function get(app) {
        return <div className="flex bg-white">{other ? <B /> : <A />}<div className="w-10 h-10 bg-white" onClick={() => { other = !other }} /></div>
      }
    """, "tests/tree-type")
    check ui.render()[20, 5] == red
    check ui.tap(20, 5)
    check ui.render()[20, 5] == green
    check ui.tap(60, 5)
    check ui.render()[20, 5] == blue
    check ui.tap(60, 5)
    check ui.render()[20, 5] == red

  test "a signal read by a component that left is set with nothing to run":
    let ui = newUi("""
      const lit = signal(0)
      let shown = true
      const runs = { lamp: 0, app: 0 }
      globalThis.report = () => JSON.stringify(runs)
      const Lamp = () => { runs.lamp++; return <div className={`w-10 h-10 ${lit.value % 2 ? 'bg-green-500' : 'bg-red-500'}`} /> }
      export function get(app) {
        runs.app++
        return (
          <div className="flex bg-white">
            {shown ? <Lamp /> : null}
            <div className="w-10 h-10 bg-blue-500 a" onClick={() => { shown = false }} />
            <div className="w-10 h-10 bg-blue-500 b" onClick={() => { lit.value++ }} />
          </div>
        )
      }
    """, "tests/tree-signal-left")
    check ui.render()[20, 5] == red
    check ui.tap(100, 5)
    check ui.render()[20, 5] == green
    check ui.tap(60, 5) # the lamp goes
    check ui.render()[20, 5] == blue
    check ui.report() == %*{"lamp": 2, "app": 2}
    check ui.tap(60, 5) # the signal has nobody: a whole get(), as any handler that marked nothing
    discard ui.render()
    check ui.report() == %*{"lamp": 2, "app": 3}

  test "code that runs where the tree reads it cannot break the tree":
    # Props, keys and components are the app's own: a getter, a toString or
    # a component may set state, throw, or ask for the tree while it is read.
    let ui = newUi("""
      let step = 0, setLoop = null, setUp = null
      const log = []
      globalThis.report = () => JSON.stringify(log)
      function Loop() {
        // Sets its own state at every run: run so many times, then left.
        const [n, setN] = useState(0)
        setLoop = setN
        if (step === 1) setN(n + 1)
        return <div className="w-10 h-10 bg-red-500 loop">{`${n}`}</div>
      }
      function Up() {
        const [n, setN] = useState(0)
        setUp = setN
        return <div className="w-10 h-10 bg-blue-500" />
      }
      function Child({ poke }) {
        // Sets a component above it while it runs.
        if (step === 2 && poke) setUp((v) => v + 1)
        return <div className="w-10 h-10 bg-green-500" />
      }
      function Thrower() {
        const [n] = useState(0)
        if (step === 5) throw new Error('thrown at step 5')
        return <div className="w-10 h-10 bg-red-500" />
      }
      export function get(app) {
        const props = { className: 'w-10 h-10 bg-white' }
        if (step === 3) {
          Object.defineProperty(props, 'title', { enumerable: true, get() { setLoop(100); setUp(100); return 't' } })
        }
        const key = step === 4 ? { toString() { setLoop(7); throw new Error('no key') } } : 'k'
        return (
          <div className="flex flex-wrap bg-white" onClick={() => { step++ }}>
            <Loop /><Up /><Child poke={step} />
            {__frameosJsx('div', props)}
            <div key={key} className="w-10 h-10 bg-white" />
            <Thrower />
          </div>
        )
      }
    """, "tests/tree-hostile", width = 300)
    check ui.render()[20, 5] == red
    # An element's key is not read (an element is matched by its place and
    # what it says, as the classic walker reads it): only the component that
    # throws fails a render.
    for step in 1 .. 7:
      check ui.tap(20, 5)
      logged.setLen(0)
      try:
        discard ui.render()
        check step != 5
      except JsAppError:
        check step == 5
    # After every one of them the UI is whole again.
    let image = ui.render()
    check image[20, 5] == red
    check image[60, 5] == blue
    check image[100, 5] == green

  test "a big list: rows put in, taken out and turned around, with garbage collected between":
    let ui = newUi("""
      let rows = []
      for (let i = 0; i < 400; i++) rows.push(i)
      let round = 0
      const Row = memo(({ n }) => {
        const [made] = useState(() => ({ n, ring: null }))
        made.ring = made // a cycle the tree's hooks hold: the collector must see them
        return <div className="w-1 h-1">{`${made.n}`}</div>
      })
      globalThis.report = () => JSON.stringify(rows.length)
      export function get(app) {
        round++
        // Garbage with cycles, for the collector to run while the tree stands.
        for (let i = 0; i < 20000; i++) { const a = {}; const b = { a }; a.b = b }
        if (round % 4 === 1) rows.reverse()
        if (round % 4 === 2) rows = rows.filter((n) => n % 3 !== 0)
        if (round % 4 === 3) rows = rows.concat(rows.map((n) => n + 1000 * round))
        if (round % 4 === 0) rows = rows.slice(0, 300).sort((a, b) => (a * 7919) % 101 - (b * 7919) % 101)
        return <div className="flex flex-wrap bg-white" onClick={() => {}}>{rows.map((n) => <Row key={n} n={n} />)}</div>
      }
    """, "tests/tree-list", width = 300, height = 300)
    discard ui.render()
    for round in 1 .. 12:
      check ui.tap(1, 1)
      discard ui.render()
      let root = ui.runtime.lastJsxForTests()
      check root.children.len == ui.report().getInt()

  test "an interpreter that starts again starts a new tree":
    let ui = newUi("""
      const Box = () => { const [on, setOn] = useState(false); return <div className={`w-10 h-10 ${on ? 'bg-green-500' : 'bg-red-500'}`} onClick={() => setOn(true)} /> }
      export function get(app) { return <div className="flex bg-white"><Box /></div> }
    """, "tests/tree-again")
    check ui.render()[20, 5] == red
    check ui.tap(20, 5)
    check ui.render()[20, 5] == green
    releaseIdleJsAppRuntimes("the test")
    check ui.render()[20, 5] == red # its state went with its interpreter
    check ui.tap(20, 5)
    check ui.render()[20, 5] == green

  test "components that come and go leave nothing behind in the heap":
    let ui = newUi("""
      const lit = signal(0)
      let n = 0
      const Cell = memo(({ i }) => {
        const [state] = useState(() => new Array(64).fill(i))
        const sum = useMemo(() => state.length + lit.value, [i])
        const ref = useRef(null)
        const cb = useCallback(() => sum, [sum])
        return <div className="w-1 h-1" onClick={cb}>{`${sum}`}</div>
      })
      export function get(app) {
        const cells = []
        for (let i = 0; i < n; i++) cells.push(<Cell key={'c' + i} i={i} />)
        return <div className="flex flex-wrap bg-white" onClick={() => { n = n ? 0 : 200 }}>{cells}<div className="w-10 h-10" /></div>
      }
    """, "tests/tree-heap", width = 300, height = 300)
    discard ui.render()
    var after: seq[int]
    for round in 1 .. 40:
      check ui.tap(290, 290)
      discard ui.render()
      if round mod 2 == 0: # empty again
        JS_RunGC(ui.runtime.js.runtime)
        after.add ui.runtime.js.heapBytes()
    # The heap with no cell in it is the size it was the first time it had none.
    check after[^1] - after[2] < 2048

  test "a picture an element names by its ref is looked up at every render":
    # What the node shows is the app's table of pictures, which no prop says:
    # a photo fetched without `keep` is gone after its render, and the element
    # that still names it, the same props as before, draws nothing.
    let picture = newImage(8, 8)
    picture.fill(rgbx(255, 0, 0, 255))
    let url = "data:image/png;base64," & base64.encode(encodeImage(picture, PngFormat))
    proc gallery(keep: bool): string =
      """
      let photo = null
      const Photo = memo(({ src }) => <img className="w-full h-full" src={src} />)
      export function get(app) {
        if (!photo) photo = frameos.fetchImage('URL', { keep: KEEP }).image
        return <div className="w-full h-full bg-white"><div className="w-full h-full"><Photo src={photo} /></div></div>
      }
      """.replace("URL", url).replace("KEEP", $keep)
    let kept = newUi(gallery(true), "tests/tree-photo-kept", width = 40, height = 20)
    check kept.render()[20, 10] == rgbx(255, 0, 0, 255)
    let first = kept.runtime.lastJsxForTests()
    check kept.render()[20, 10] == rgbx(255, 0, 0, 255)
    check kept.runtime.lastJsxForTests() == first # the same picture: the same nodes
    let transient = newUi(gallery(false), "tests/tree-photo", width = 40, height = 20)
    check transient.render()[20, 10] == rgbx(255, 0, 0, 255)
    check transient.render()[20, 10] == rgbx(255, 255, 255, 255)

  test "a component that names a picture by its ref runs again when the picture is another":
    # What a ref names is the app's table of pictures, which no prop says. A
    # component whose output names a picture runs again at a whole render
    # where the ref names another picture, or none, and is left where it is
    # the picture it was (it ran at every render: twenty cards with a photo
    # were 20 ms of every frame on an ESP32-S3). A component with no hook
    # lets its props go once it ran (nothing runs it alone), so it runs then
    # from the component above it that kept its props, never alone with none
    # (the Kitchen sink's Paint, 2026-12-19).
    let picture = newImage(8, 8)
    picture.fill(rgbx(255, 0, 0, 255))
    let url = "data:image/png;base64," & base64.encode(encodeImage(picture, PngFormat))
    proc wall(keep: bool): string =
      """
      let photo = null, runs = 0
      globalThis.report = () => JSON.stringify(runs)
      const Frame = ({ src, label }) => { runs++; return <div className="w-full h-full"><img className="w-full h-full" src={src} /></div> }
      const Card = memo(({ src }) => <div className="w-full h-full"><Frame src={src} label="a" /></div>)
      export function get(app) {
        if (!photo) photo = frameos.fetchImage('URL', { keep: KEEP }).image
        return (
          <div className="flex w-full h-full bg-white">
            <div className="w-1/2 h-full"><Frame src={photo} label="b" /></div>
            <div className="w-1/2 h-full"><Card src={photo} /></div>
          </div>
        )
      }
      """.replace("URL", url).replace("KEEP", $keep)
    # Kept: the same picture at every render. The Frame under get() runs
    # with it, as any component under one that ran; Card's is left.
    let kept = newUi(wall(true), "tests/tree-photo-plain", width = 40, height = 20)
    for round in 1 .. 3:
      let image = kept.render()
      check image[10, 10] == rgbx(255, 0, 0, 255)
      check image[30, 10] == rgbx(255, 0, 0, 255)
      check kept.report() == %(round + 1)
    # Not kept: gone after its render. Card's Frame runs again, from Card,
    # and shows nothing; then its ref names what it did (nothing), and it is left.
    let gone = newUi(wall(false), "tests/tree-photo-plain-gone", width = 40, height = 20)
    for round, (color, runs) in [(rgbx(255, 0, 0, 255), 2), (rgbx(255, 255, 255, 255), 4),
        (rgbx(255, 255, 255, 255), 5)]:
      let image = gone.render()
      check image[10, 10] == color
      check image[30, 10] == color
      check gone.report() == %runs

  test "a hook where no tree keeps it is its first state":
    # A drawing's component (an <svg> is read and let go): useState is what
    # it starts as, and its setter sets nothing.
    let drawing = newUi("""
      const Dot = () => {
        const [fill, setFill] = useState('#22c55e')
        const r = useMemo(() => 20, [])
        const ref = useRef(7)
        setFill('#000000')
        return <circle cx="100" cy="50" r={r + ref.current - 7} fill={fill} />
      }
      export function get(app) {
        return <svg width="200" height="100" viewBox="0 0 200 100"><rect width="200" height="100" fill="#ef4444" /><Dot /></svg>
      }
    """, "tests/tree-static-svg")
    check drawing.render()[100, 50] == green
    check drawing.render()[100, 50] == green

suite "effects and context":
  test "an effect runs once the tree is read, before it is drawn, and again when a dep changes":
    let ui = newUi("""
      const log = []
      globalThis.report = () => JSON.stringify(log)
      function Box({ n }) {
        const [lit, setLit] = useState(false)
        useEffect(() => {
          log.push('run ' + n)
          setLit(n > 0)
          return () => log.push('clean ' + n)
        }, [n])
        useEffect(() => { log.push('every') })
        return <div className={`w-10 h-10 ${lit ? 'bg-green-500' : 'bg-red-500'}`} />
      }
      let n = 0
      export function get(app) {
        return <div className="flex bg-white"><Box n={n} /><div className="w-10 h-10 bg-blue-500" onClick={() => { n++ }} /></div>
      }
    """, "tests/tree-effect")
    # What the effect set is drawn by the render that ran it.
    check ui.render()[5, 5] == red
    check ui.report() == %*["run 0", "every"]
    check ui.tap(60, 5)
    check ui.render()[5, 5] == green
    # The cleanup of the effect before, then the effect; the one without deps
    # at every run, the run its own state asked for included.
    check ui.report() == %*["run 0", "every", "clean 0", "run 1", "every", "every"]

  test "a component that goes runs its effects' cleanups":
    let ui = newUi("""
      const log = []
      globalThis.report = () => JSON.stringify(log)
      function Timer({ id }) {
        useEffect(() => { log.push('start ' + id); return () => log.push('stop ' + id) }, [])
        return <div className="w-10 h-10 bg-red-500" />
      }
      let shown = ['a', 'b']
      export function get(app) {
        return (
          <div className="flex bg-white">
            {shown.map((id) => <Timer key={id} id={id} />)}
            <div className="w-10 h-10 bg-blue-500 drop" onClick={() => { shown = ['b'] }} />
          </div>
        )
      }
    """, "tests/tree-effect-cleanup")
    discard ui.render()
    check ui.report() == %*["start a", "start b"]
    check ui.tap(100, 5)
    discard ui.render()
    check ui.report() == %*["start a", "start b", "stop a"]

  test "an effect that sets get()'s own state runs get() again before the render draws":
    let ui = newUi("""
      let runs = 0
      globalThis.report = () => JSON.stringify({ runs })
      export function get(app) {
        runs++
        const [ready, setReady] = useState(false)
        useEffect(() => { setReady(true) }, [])
        return <div className={`w-20 h-10 ${ready ? 'bg-green-500' : 'bg-red-500'}`} />
      }
    """, "tests/tree-effect-root")
    check ui.render()[5, 5] == green
    check ui.report() == %*{"runs": 2}

  test "a ref has its element's box before the effects run, and what they set is drawn in the same render":
    let ui = newUi("""
      const log = []
      globalThis.report = () => JSON.stringify(log)
      function Measured() {
        const box = useRef(null)
        const [wide, setWide] = useState(false)
        useEffect(() => {
          log.push(box.current && [box.current.x, box.current.y, box.current.width, box.current.height])
          setWide(box.current !== null && box.current.width > 50)
        })
        return (
          <div className="flex bg-white">
            <div className="w-5 h-10" />
            <div ref={box} className={`w-20 h-10 ${wide ? 'bg-green-500' : 'bg-red-500'}`} />
          </div>
        )
      }
      let called = null
      export function get(app) {
        return <div className="flex flex-col bg-white"><Measured /><div className="h-2" ref={(b) => { called = b }} /></div>
      }
      globalThis.report = () => JSON.stringify({ log, called })
    """, "tests/tree-ref")
    # The effect saw the box laid out, and set what the same render drew.
    let first = ui.render()
    check first[30, 5] == green
    let r = ui.report()
    check r["log"][0] == %*[20, 0, 80, 40]
    # A function ref is called with its box.
    check r["called"] == %*{"x": 0, "y": 40, "width": 200, "height": 8}

  test "useContext reads the nearest Provider, and a new value runs what read it, memo() or not":
    let ui = newUi("""
      const Theme = createContext('red')
      const runs = { swatch: 0, plain: 0 }
      globalThis.report = () => JSON.stringify(runs)
      const Swatch = memo(function Swatch() {
        runs.swatch++
        const color = useContext(Theme)
        return <div className={`w-10 h-10 bg-${color}-500`} />
      })
      function Plain() {
        runs.plain++
        return <div className="w-10 h-10 bg-blue-500" />
      }
      let color = 'green'
      export function get(app) {
        return (
          <div className="flex bg-white">
            <Swatch />
            <Theme.Provider value={color}>
              <Swatch />
              <Plain />
            </Theme.Provider>
            <div className="w-10 h-10 bg-blue-500" onClick={() => { color = color === 'green' ? 'red' : 'green' }} />
          </div>
        )
      }
    """, "tests/tree-context")
    var image = ui.render()
    check image[5, 5] == red    # no Provider above: the default
    check image[45, 5] == green # the Provider's value
    check ui.report() == %*{"swatch": 2, "plain": 1}
    check ui.tap(140, 5)
    image = ui.render()
    check image[5, 5] == red
    check image[45, 5] == red
    # The memo()'d reader under the Provider ran again; the one outside did not.
    check ui.report() == %*{"swatch": 3, "plain": 2}

  test "effects that never settle, throw, or set state as their component goes cannot break the tree":
    let ui = newUi("""
      let step = 0, spin = null
      function Spin() {
        // Its effect sets its state at every run: run so many times, then left.
        const [n, setN] = useState(0)
        spin = setN
        useEffect(() => { if (step === 1) setN(n + 1) })
        return <div className="w-10 h-10 bg-red-500">{`${n}`}</div>
      }
      function Bad() {
        useEffect(() => {
          if (step === 2) throw new Error('effect thrown')
          return () => { if (step === 4) throw new Error('cleanup thrown') }
        })
        return <div className="w-10 h-10 bg-blue-500" />
      }
      function Gone() {
        // Its cleanup sets its own state, which is no more, and a sibling's.
        const [n, setN] = useState(0)
        useEffect(() => () => { setN(5); spin((v) => v + 1) }, [])
        return <div className="w-10 h-10 bg-green-500" />
      }
      export function get(app) {
        return (
          <div className="flex flex-wrap bg-white" onClick={() => { step++ }}>
            <Spin /><Bad />{step < 6 ? <Gone /> : null}
          </div>
        )
      }
    """, "tests/tree-effect-hostile", width = 300)
    check ui.render()[20, 5] == red
    for step in 1 .. 7:
      check ui.tap(20, 5)
      try:
        discard ui.render()
        check step notin [2, 4]
      except JsAppError:
        check step in [2, 4]
    let image = ui.render()
    check image[20, 5] == red
    check image[60, 5] == blue

  test "a cleanup that drops what holds the tree leaves no tree to break":
    let ui = newUi("""
      let shown = true
      function Gone() {
        useEffect(() => () => { globalThis.__frameosApps = {} }, [])
        return <div className="w-10 h-10 bg-green-500" />
      }
      export function get(app) {
        return <div className="flex bg-white" onClick={() => { shown = false }}>{shown ? <Gone /> : null}<div className="w-10 h-10 bg-red-500" /></div>
      }
    """, "tests/tree-effect-entry")
    check ui.render()[20, 5] == green
    check ui.tap(20, 5)
    for i in 0 .. 2:
      try: discard ui.render()
      except JsAppError: discard

var testClock = 100.0
suite "motion":
  setup:
    motionClock = proc(): float64 = testClock

  test "a tree taken out and put back later is a new reading's, not the last one's":
    # The tree is an object of the app's entry, which its code can reach: one
    # put back after another tree was read names places in a list that is gone.
    let ui = newUi("""
      const { useState } = globalThis;
      let turn = 0;
      let kept = null;
      const entry = () => Object.values(globalThis.__frameosApps)[0];
      function Row({ n }) { const [v] = useState(n); return <div className="p-1">{"r" + v}</div>; }
      export function get() {
        turn++;
        if (turn === 2) { kept = entry().tree; entry().tree = undefined; }
        if (turn === 4) entry().tree = kept;
        const rows = [];
        for (let i = 0; i < (turn === 3 ? 1 : 12); i++) rows.push(<Row key={i} n={i} />);
        return <div className="flex flex-col w-full h-full bg-white">{rows}</div>;
      }
      globalThis.report = () => JSON.stringify(turn);
    """, "tests/tree-put-back", width = 300)
    for i in 0 ..< 7:
      let image = ui.render()
      check image.width == 300
    check ui.report().getInt() == 7

  test "two apps of one scene that share a tree cannot read past their lists":
    let ui = newUi("""
      const { useState } = globalThis;
      let turn = 0;
      let first = null;
      const entry = () => Object.values(globalThis.__frameosApps)[0];
      function Row({ n }) { const [v] = useState(n); return <div className="p-1">{"r" + v}</div>; }
      export function get() {
        turn++;
        if (turn % 2 === 0) { const now = entry().tree; entry().tree = first ?? undefined; first = now; }
        const rows = [];
        for (let i = 0; i < 1 + (turn * 7) % 23; i++) rows.push(<Row key={(i * 5) % 29} n={i} />);
        return <div className="flex flex-col w-full h-full bg-white">{rows}</div>;
      }
      globalThis.report = () => JSON.stringify(turn);
    """, "tests/tree-swapped", width = 300)
    for i in 0 ..< 40: discard ui.render()
    check ui.report().getInt() == 40

  test "a UI with motion under way asks for its next frame, which no get() draws":
    let ui = newUi("""
      let gets = 0
      globalThis.report = () => JSON.stringify(gets)
      export function get(app) {
        gets++
        return <div className="relative w-full h-full bg-white"><div className="absolute left-10 top-10 w-10 h-10 bg-red-500 animate-spin" /></div>
      }
    """, "tests/motion")
    testClock = 100.0
    var ctx = ui.context
    discard ui.runtime.get(ui.owner, %*{}, ctx)
    check ctx.nextSleep > 0 and ctx.nextSleep <= MotionFrameSeconds + 1e-6
    check motionFramesAsked
    check ui.report() == %*1
    # The next frame: a quarter turn later, drawn from the tree it has.
    testClock = 100.125
    ctx = ui.context
    let turned = ui.runtime.get(ui.owner, %*{}, ctx).asImage()
    check ui.report() == %*1
    check ctx.nextSleep > 0 and ctx.nextSleep <= MotionFrameSeconds + 1e-6
    # An eighth of a turn: the square's corner sticks out past its edge.
    check turned[39, 59] != rgbx(255, 255, 255, 255) or turned[60, 39] != rgbx(255, 255, 255, 255)

  test "a transition starts when the classes change and ends without another get()":
    let ui = newUi("""
      let gets = 0, on = false
      globalThis.report = () => JSON.stringify(gets)
      export function get(app) {
        gets++
        return (
          <div className="flex w-20 h-10 bg-white" onClick={() => { on = true }}>
            <div className={`w-10 h-10 bg-red-500 transition-opacity duration-500 ease-linear ${on ? 'opacity-100' : 'opacity-0'}`} />
          </div>
        )
      }
    """, "tests/motion-transition")
    testClock = 200.0
    var ctx = ui.context
    discard ui.runtime.get(ui.owner, %*{}, ctx)
    check ctx.nextSleep < 0 # nothing moves
    check ui.tap(20, 5)
    ctx = ui.context
    discard ui.runtime.get(ui.owner, %*{}, ctx) # the class changed: it begins
    check ui.report() == %*2
    check ctx.nextSleep > 0
    testClock = 200.25
    ctx = ui.context
    let half = ui.runtime.get(ui.owner, %*{}, ctx).asImage()
    check ui.report() == %*2
    check half[20, 5].g.int in 140 .. 180
    testClock = 201.0
    ctx = ui.context
    let done = ui.runtime.get(ui.owner, %*{}, ctx).asImage()
    check done[20, 5] == red
    check ctx.nextSleep < 0 # over: no more frames
