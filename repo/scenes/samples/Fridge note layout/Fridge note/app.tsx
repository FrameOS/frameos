// A slip of paper under every scene, to write on with a finger. The note is
// kept on the frame in a field of the layout's own, so it is there whatever
// scene shows, and after a sleep or a restart.
//
// How it draws: the slip is a canvas (frameos.canvas) the ink goes into a
// piece at a time as the finger moves, one curve through its points, so the
// panel repaints the piece alone. The strokes are kept beside it, in parts of
// a thousand of the slip, and a canvas made afresh gets them drawn again.
const on = (value) => value !== false && value !== 'false'
const SHARE = { quarter: 0.25, third: 0.34, half: 0.5 }
const MOST = 3000 // points in a note: it is drawn again whole after a sleep
const PUT_BACK = 10 * 60 // seconds the note torn off can be put back

const inked = signal(0)
let canvas = null
let strokes = []
let live = null
let drawn = 0
let box = { w: 1, h: 1, pen: 3 }

const x = (v) => (v * box.w) / 1000
const y = (v) => (v * box.h) / 1000

// Path data of a stroke [x, y, x, y, ...] from its segment `from` on: curves
// from middle to middle, each point the control of its own, and with `end`
// the last straight piece.
export function curve(points, from, end) {
  const n = points.length / 2
  const px = (k) => Math.round(x(points[2 * k]) * 10) / 10
  const py = (k) => Math.round(y(points[2 * k + 1]) * 10) / 10
  const mid = (k) => `${(px(k) + px(k + 1)) / 2} ${(py(k) + py(k + 1)) / 2}`
  if (n < 2) return `M${px(0)} ${py(0)}h0.1`
  let d = from > 0 ? `M${mid(from - 1)}` : `M${px(0)} ${py(0)}L${mid(0)}`
  for (let k = Math.max(1, from); k < n - 1; k++) d += `Q${px(k)} ${py(k)} ${mid(k)}`
  if (end) d += `L${px(n - 1)} ${py(n - 1)}`
  return d
}

const draw = (d) => frameos.draw(canvas,
  <path d={d} fill="none" stroke="#000000" strokeWidth={box.pen} strokeLinecap="round" strokeLinejoin="round" />)

function paintAll(lines) {
  frameos.clear(canvas, '#ffffff')
  if (lines) {
    const gap = Math.max(24, box.pen * 14)
    let d = ''
    for (let at = gap * 1.3; at < box.h - 6; at += gap) d += `M0 ${Math.round(at)}h${box.w}`
    if (d) frameos.draw(canvas, <path d={d} fill="none" stroke="#aaaaaa" strokeWidth={1} />)
  }
  for (const stroke of strokes) draw(curve(stroke, 0, true))
}

const keep = () => frameos.setState('note', { strokes, at: Date.now() })
const points = () => strokes.reduce((sum, stroke) => sum + stroke.length / 2, 0)

// A finger reports every pixel or two: nearer points only add weight.
function addPoint(px, py) {
  const at = [Math.round((px * 1000) / box.w), Math.round((py * 1000) / box.h)]
  const n = live.length
  if (n) {
    const dx = x(at[0] - live[n - 2])
    const dy = y(at[1] - live[n - 1])
    if (dx * dx + dy * dy < 9) return
  }
  live.push(...at)
}

const down = (e) => {
  if (!canvas || points() >= MOST) return false
  live = []
  drawn = 0
  addPoint(e.localX, e.localY)
  draw(curve(live, 0, false))
  inked.value++
}
const moveTo = (e) => {
  if (!live || !e.buttons) return false
  const passed = Array.isArray(e.points) ? e.points : []
  for (let i = 0; i + 1 < passed.length; i += 2) addPoint(passed[i], passed[i + 1])
  addPoint(e.localX, e.localY)
  const n = live.length / 2
  if (n < 2 || n - 1 <= drawn) return false
  draw(curve(live, drawn, false))
  drawn = n - 1
  inked.value++
}
const up = () => {
  if (!live) return false
  if (live.length > 2) draw(curve(live, drawn, true))
  strokes = [...strokes, live]
  live = null
  keep()
  inked.value++
}

const Slip = memo(({ w, h, src }) => {
  inked.value
  return <img className={`w-[${w}px] h-[${h}px]`} src={src} onPointerDown={down} onPointerMove={moveTo} onPointerUp={up} />
})

export function get(app, context) {
  const frame = app.frame
  // Under a scene that asks for the whole screen too, unless told not to: a
  // photo is where a note belongs, and a slip that is gone looks like no layout.
  if (frame.systemScene || frame.typing || (frame.fullScreen && String(app.state.aside) === 'true')) return <yield />
  const W = context.imageWidth ?? frame.width
  const H = context.imageHeight ?? frame.height
  const u = Math.max(Math.min(W, H) / 100, 3.2)
  const wide = W > H * 1.25
  const share = SHARE[app.state.size] || SHARE.third
  const slipW = wide ? Math.round(W * share) : W
  const slipH = wide ? H : Math.round(H * share)
  const edge = 2
  const w = slipW - (wide ? edge : 0)
  const h = slipH - (wide ? 0 : edge)
  if (box.w !== w || box.h !== h) live = null
  box = { w, h, pen: Math.max(3, Math.round(u * 0.8)) }
  if (!live) strokes = (app.state.note && app.state.note.strokes) || []
  canvas = frameos.canvas('note', w, h, '#ffffff')
  const look = `${w} ${h} ${on(app.state.lines)} ${(app.state.torn || {}).count || 0}`
  if (canvas && (canvas.fresh || frameos.recall('look') !== look)) {
    paintAll(on(app.state.lines))
    frameos.remember('look', look)
  }

  // The corner: turned up it tears the note off, and on a clean slip it puts
  // the last one back for a while.
  const torn = app.state.torn || {}
  const old = !strokes.length && !live && torn.strokes && torn.strokes.length && Date.now() - torn.at < PUT_BACK * 1000
  const corner = Math.round(u * 13)
  const tear = () => {
    const count = (torn.count || 0) + 1
    if (old) {
      frameos.setState('note', { strokes: torn.strokes, at: Date.now() })
      frameos.setState('torn', { count })
    } else {
      frameos.setState('torn', { strokes, at: Date.now(), count })
      frameos.setState('note', { strokes: [] })
    }
    strokes = []
  }
  const scene = <div className="flex flex-col flex-1 min-w-0 min-h-0"><yield /></div>
  return (
    <div className={`flex ${wide ? 'flex-row' : 'flex-col'} w-full h-full bg-white text-black`}>
      {scene}
      <div className={`relative shrink-0 w-[${slipW}px] h-[${slipH}px] border-black ${wide ? 'border-l-2' : 'border-t-2'}`}>
        {canvas ? <Slip w={w} h={h} src={canvas} /> : null}
        {strokes.length || live || old ? (
          <div className={`absolute right-0 bottom-0 w-[${corner}px] h-[${corner}px]`} onPointerDown={() => {}} onPointerUp={tear}>
            <svg width={corner} height={corner} viewBox="0 0 24 24">
              <path d="M24 4V24H4Z" fill="#ffffff" />
              <path d="M24 4L4 24V4Z" fill={old ? '#000000' : '#ffffff'} stroke="#000000" strokeWidth={1.2} strokeLinejoin="round" />
            </svg>
          </div>
        ) : null}
      </div>
    </div>
  )
}
