// Frame bench: scroll (workload 1), fast panels only. A long page scrolled by
// a finger: 400 rows of a colored mark, a number and a line of words under a
// bar that stays, drawn as the Browser and the Code editor draw theirs, a
// virtualized list (docs/jsx-ui.md "onScroll"): a box as tall as all its
// rows, spacers for the rows out of sight, and only the rows around where it
// is scrolled to built, in pieces memo() keeps. The bench drags it with a
// finger (three flicks the box glides on after, and a slow drag) and times
// what the firmware sums each gesture's pictures up in (`render:burst`): the
// box's pixels moved, the look that finds the move, the strip drawn, and a
// get() when the rows built no longer cover what shows. Its rows are the
// Browser's kind (a line of text, a small shape) on one flat color, the
// path a scroll's move is made for: a 1 px border under each row made each
// picture 40 % slower on the ESP-Mosaico (2026-12-04, docs/perf-todo.md).
const ROWS = 400
const ROW = 24 // a row's height, in the UI's pixels
const CHUNK = 8 // rows built as one piece
const BAR = 28
const WORDS = ('frame scene panel pixel paper light morning garden river window letter quiet ' +
  'number station market winter signal harbor meadow lantern island bridge orchard ' +
  'compass thunder velvet copper saddle timber').split(' ')
const MARKS = ['bg-red-600', 'bg-blue-600', 'bg-green-600', 'bg-amber-500']

let scrollY = 0
let built = [0, 0] // the rows built span this much of the box
let viewH = 400

function words(seed, count) {
  const out = []
  let x = seed
  for (let i = 0; i < count; i++) {
    x = (x * 75 + 74) % 65537
    out.push(WORDS[x % WORDS.length])
  }
  return out.join(' ')
}

const Chunk = memo(({ c }) => {
  const rows = []
  for (let i = c * CHUNK; i < Math.min(ROWS, (c + 1) * CHUNK); i++) {
    rows.push(
      <div className={`flex flex-row items-center gap-2 px-2 h-[${ROW}px] shrink-0`}>
        <div className={`w-2 h-2 rounded-full ${MARKS[i % 4]}`} />
        <span className="text-sm font-bold">{String(i + 1)}</span>
        <span className="text-sm truncate flex-1">{words(i * 13 + 5, 3)}</span>
      </div>
    )
  }
  return <div className="flex flex-col shrink-0">{rows}</div>
})

export function get(app, context) {
  const height = (context && context.imageHeight) || app.frame.height
  viewH = Math.max(40, height - BAR)
  const per = CHUNK * ROW
  const chunks = Math.ceil(ROWS / CHUNK)
  const first = Math.max(0, Math.floor((scrollY - viewH) / per))
  const last = Math.min(chunks, Math.ceil((scrollY + 2 * viewH) / per))
  const kids = []
  if (first > 0) kids.push(<div className={`h-[${first * per}px] shrink-0`} />)
  for (let c = first; c < last; c++) kids.push(<Chunk key={c} c={c} />)
  if (last < chunks) kids.push(<div className={`h-[${(ROWS - last * CHUNK) * ROW}px] shrink-0`} />)
  built = [first === 0 ? -Infinity : first * per, last >= chunks ? Infinity : last * per]
  return (
    <div className="flex flex-col w-full h-full bg-white text-black">
      <div className={`h-[${BAR}px] shrink-0 px-2 flex items-center bg-gray-800 text-white text-sm font-bold`}>Frame bench: scroll</div>
      <div className="flex flex-col flex-1 min-h-0 overflow-y-auto"
        onScroll={(e) => {
          scrollY = e.scrollTop
          // The rows built still cover what shows: nothing to build again.
          if (scrollY >= built[0] && scrollY + viewH <= built[1]) return false
        }}>
        {kids}
      </div>
    </div>
  )
}
