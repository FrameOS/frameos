## A drawing an app returns (`<svg>` from get()), frame after frame on an
## LCD: the reader takes the nodes that say what they said last frame
## (jsx.nim jsxDrawing's `old`), pixie takes the elements it parsed them into
## from the kept parse of that frame (parseSvg's `previous`), and the compare
## knows those by identity. Pinned here: each frame drawn into the LCD's
## buffers is the picture a whole render draws, what changed is all that is
## parsed, a node whose group says something new is parsed again under it, a
## gradient that changed repaints what it fills, and a drawing no kept frame
## holds is not kept by the runtime.

import std/[json, unittest]
import pixie
import pixie/fileformats/svg

import frameos/js_runtime/app_runtime
import frameos/utils/svg_frames
import frameos/types
import frameos/values

const
  W = 400
  H = 300
  App = """
const Cell = memo(({ x, y, on }) => <rect x={x} y={y} width={18} height={18} fill={on ? '#d13c3c' : '#2f6fe0'} />)

export function get(app) {
  const n = Number(app.config.n || 0)
  const cells = []
  for (let i = 0; i < 60; i++) {
    cells.push(<Cell key={i} x={(i % 10) * 20 + 10} y={Math.floor(i / 10) * 20 + 10} on={i === n % 60} />)
  }
  return (
    <svg width={400} height={300} viewBox="0 0 400 300">
      <defs>
        <linearGradient id="ramp" gradientUnits="userSpaceOnUse" x1="220" y1="0" x2={260 + (n % 3) * 50} y2="0">
          <stop offset="0" stopColor="#000000" />
          <stop offset="1" stopColor="#ffffff" />
        </linearGradient>
      </defs>
      <rect x={0} y={0} width={400} height={300} fill="#ffffff" />
      <g>{cells}</g>
      <rect x={220} y={10} width={160} height={30} fill="url(#ramp)" />
      <g fill={n % 2 ? '#000000' : '#999999'}>
        <circle cx={300} cy={100} r={20} />
        <circle cx={350} cy={100} r={20} />
      </g>
      <g transform={`translate(${n * 7} 0)`}>
        <path d="M10 220 L60 220 L35 260 Z" fill="#40a040" />
      </g>
      <text x={220} y={200} fontSize={24} fill="#000000">{n < 6 ? 'early' : 'late'}</text>
    </svg>
  )
}
"""

  # A dial on a sky: a gradient over the whole panel, which covers it
  # opaquely as a colour does, so a frame repaints what moved (the hand).
  Sky = """
export function get(app) {
  const n = Number(app.config.n || 0)
  const a = n * 0.4
  return (
    <svg width={400} height={300} viewBox="0 0 400 300">
      <defs>
        <radialGradient id="sky" gradientUnits="userSpaceOnUse" cx="200" cy="120" r="260">
          <stop offset="0" stopColor="#ffd27a" />
          <stop offset="1" stopColor="#1c2a52" />
        </radialGradient>
      </defs>
      <rect width={400} height={300} fill="url(#sky)" />
      <circle cx={200} cy={150} r={90} fill="none" stroke="#ffffff" strokeWidth={3} />
      <line x1={200} y1={150} x2={200 + 80 * Math.sin(a)} y2={150 - 80 * Math.cos(a)} stroke="#ffffff" strokeWidth={4} />
    </svg>
  )
}
"""

proc testLogger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) = discard
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

type Drawing = object
  runtime: JsAppRuntime
  owner: AppRoot
  scene: FrameScene

proc newDrawing(id: string, source = App): Drawing =
  let config = FrameConfig(width: W, height: H, rotate: 0, scalingMode: "cover", debug: true,
    saveAssets: %*false, assetsPath: "/tmp", device: "framebuffer")
  result.scene = FrameScene(id: id.SceneId, frameConfig: config, state: %*{}, logger: testLogger(config))
  result.owner = AppRoot(nodeId: 1.NodeId, nodeName: "drawing", appKeyword: "drawing", scene: result.scene,
    frameConfig: config)
  result.runtime = newJsAppRuntime(category = "data", outputType = "image", source = source,
    sourceName = "app.tsx", sources = %*{"app.tsx": source})

proc whole(d: Drawing, n: int): Image =
  ## The frame rendered on its own: parsed and drawn whole, nothing kept.
  let context = ExecutionContext(scene: d.scene, event: "render", payload: %*{},
    hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1,
    decodeTargetImage: nil, decodeTargetNodeId: 1.NodeId, decodeTargetScalingMode: "stretch",
    wholeFrame: false)
  d.runtime.get(d.owner, %*{"n": n}, context).asImage()

proc intoPanel(d: Drawing, target: Image, n: int) =
  ## One render into an LCD's buffer, the way the ESP32's render does it.
  let context = ExecutionContext(scene: d.scene, event: "render", payload: %*{},
    hasImage: true, image: target, loopIndex: 0, loopKey: ".", nextSleep: -1,
    decodeTargetImage: target, decodeTargetNodeId: 1.NodeId, decodeTargetScalingMode: "stretch",
    wholeFrame: true, backgroundPending: true, backgroundColor: rgba(255, 255, 255, 255).color)
  beginPanelFrame(target.bufferPointer, 1)
  discard d.runtime.get(d.owner, %*{"n": n}, context).asImage()
  endPanelFrame()

proc strays(a, b: Image): int =
  ## Pixels further apart than RGB565 and an anti-aliased edge go.
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      let (p, q) = (a[x, y], b[x, y])
      if abs(p.r.int - q.r.int) > 9 or abs(p.g.int - q.g.int) > 9 or abs(p.b.int - q.b.int) > 9:
        inc result

suite "a drawing an app returns, frame after frame":
  test "each frame is what a whole render draws, and only what changed is parsed":
    forgetPanelFrames()
    let
      d = newDrawing("tests/drawing-reuse")
      reference = newDrawing("tests/drawing-reuse-whole")
    var buffers: array[3, Image]
    for i in 0 .. 2:
      buffers[i] = newImage565(W, H)
    var
      background: SvgNode
      kept = 0
    for n in 0 .. 11:
      svgNodesTakenForTest = 0
      svgNodesParsedForTest = 0
      let target = buffers[n mod 3]
      d.intoPanel(target, n)
      checkpoint "frame " & $n & ": " & $svgNodesParsedForTest & " nodes parsed, " & $svgNodesTakenForTest &
        " taken, " & $svgFramePixelsForTest & " pixels repainted"
      check strays(target, reference.whole(n)) <= 4
      let root = d.runtime.lastJsxForTests()
      check d.runtime.lastDrawingForTests() == root
      if n == 0:
        check svgNodesTakenForTest == 0
        background = root.children[1]
      else:
        # The background, the gradient's rect, the 58 cells that did not
        # change: taken, not parsed. Parsed: the two cells that did, the
        # group the moving path is in and its path, the circles' group and
        # its two circles (what they inherit changed), the defs (a gradient
        # is the document's): about ten nodes of seventy.
        check svgNodesTakenForTest >= 3
        check svgNodesParsedForTest <= 12
        check root.children[1] == background # the reader's very node
        inc kept
    check kept == 11

  test "a drawing no kept frame holds is not kept by the runtime":
    forgetPanelFrames()
    let d = newDrawing("tests/drawing-reuse-plain")
    discard d.whole(0)
    check d.runtime.lastDrawingForTests().isNil
    let target = newImage565(W, H)
    d.intoPanel(target, 1)
    check not d.runtime.lastDrawingForTests().isNil
    forgetPanelFrames()
    # The next render finds no kept frame of it: read against nothing, and
    # still the right picture.
    svgNodesTakenForTest = 0
    d.intoPanel(target, 2)
    check svgNodesTakenForTest == 0
    check strays(target, d.whole(2)) <= 4

  test "a gradient over the whole panel covers it: a frame repaints what moved":
    forgetPanelFrames()
    let
      d = newDrawing("tests/drawing-sky", Sky)
      reference = newDrawing("tests/drawing-sky-whole", Sky)
    var buffers: array[3, Image]
    for i in 0 .. 2:
      buffers[i] = newImage565(W, H)
    for n in 0 .. 8:
      let target = buffers[n mod 3]
      svgFramePixelsForTest = W * H # what a frame drawn whole, which keeps no count, leaves
      d.intoPanel(target, n)
      checkpoint "frame " & $n & ": " & $svgFramePixelsForTest & " pixels repainted"
      check strays(target, reference.whole(n)) <= 4
      if n >= 3:
        # Each buffer holds a frame by now: the hand where it was and where
        # it is, never the whole sky.
        check svgFramePixelsForTest < W * H div 4
