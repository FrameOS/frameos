// @name Calculator
// @background #000000
// @refresh 3600
// A calculator: five rows of keys share the height under the display, active:
// lights the key under the finger, and the operator waiting for its second
// number stays lit. = again repeats the last operation (2 + 3 = 5, = 8, = 11),
// as a pocket one does. A keyboard types into it as into a desktop one
// (onEvent): the digits, . or a comma, + - * / (or x), = or Enter, %, F9 for
// ±, Backspace, and Escape or Delete to clear.
const rows = [
  ['C', '±', '%', '÷'],
  ['7', '8', '9', '×'],
  ['4', '5', '6', '−'],
  ['1', '2', '3', '+'],
]
const ops = {
  '+': (a, b) => a + b,
  '−': (a, b) => a - b,
  '×': (a, b) => a * b,
  '÷': (a, b) => a / b,
}

let display = '0'
let acc = null
let op = null
let fresh = true
let lastOp = null // what = repeats: the operator and its second number
let lastArg = null

// What a key changes on the screen: the display, the sum above it and which
// operator is lit. They are signals: a tap runs only the <Screen /> and the
// <OpKey />s that read them, not get().
const shown = signal('0')
const sumLine = signal('')
const lit = { '÷': signal(false), '×': signal(false), '−': signal(false), '+': signal(false) }
const showSum = () => {
  shown.value = display
  sumLine.value = op && acc !== null ? `${formatNumber(acc)} ${op}` : ''
  for (const key in lit) lit[key].value = key === op && fresh
}

// The sum in progress outlives the render: a board may start each render with
// a fresh module, and a frame rendered on its server does, at every tap.
let recalled = false
const recallSum = () => {
  if (recalled) return
  recalled = true
  const kept = frameos.recall('sum')
  if (kept) {
    display = kept.display
    acc = kept.acc
    op = kept.op
    fresh = kept.fresh
    lastOp = kept.lastOp
    lastArg = kept.lastArg
  }
  showSum()
}
const rememberSum = () => frameos.remember('sum', { display, acc, op, fresh, lastOp, lastArg })

// High contrast where the panel shows no color (black and white, greys), or
// when the scene's Contrast setting asks for it.
const highContrast = (app) => {
  const mode = app.state.contrast || 'auto'
  return mode === 'high' || (mode === 'auto' && app.frame.color === false)
}

const THEMES = {
  color: {
    page: 'bg-black',
    sum: 'text-neutral-500',
    display: 'text-white',
    lit: 'bg-white text-orange-500',
    op: 'bg-orange-500 text-white active:bg-orange-300',
    fn: 'bg-neutral-400 text-black active:bg-neutral-200',
    digit: 'bg-neutral-800 text-white active:bg-neutral-600',
  },
  high: {
    page: 'bg-white',
    sum: 'text-black',
    display: 'text-black',
    lit: 'bg-white text-black border-4 border-black',
    op: 'bg-black text-white',
    fn: 'bg-white text-black border-2 border-black font-bold',
    digit: 'bg-white text-black border-2 border-black',
  },
  // Colour e-paper (a Spectra's six inks): no greys, which it makes noise
  // of. Black keys outlined in white, white function keys, and the operators
  // in the yellow ink with black signs.
  ink: {
    page: 'bg-black',
    sum: 'text-white',
    display: 'text-white',
    lit: 'bg-black text-[#ffff00] border-4 border-[#ffff00]',
    op: 'bg-[#ffff00] text-black font-bold',
    fn: 'bg-white text-black font-bold',
    digit: 'bg-black text-white border-2 border-white',
  },
}
const themeOf = (app) => (highContrast(app) ? THEMES.high : app.frame.paper === true ? THEMES.ink : THEMES.color)

// The keys take whatever height the screen has, so their labels and the
// display grow with them: a tall screen should not show pocket-sized digits.
// 156 px is the padding, the smallest display, its gap and the row gaps.
const sizes = (height) => {
  const keyHeight = (height - 156) / 5
  const roomy = { pad: 'p-4', padPx: 16, gap: 'gap-3', keyGap: 'gap-2' }
  if (keyHeight >= 180) return { ...roomy, key: 'text-7xl', display: 96, sum: 'text-3xl h-10', top: 'h-36' }
  if (keyHeight >= 120) return { ...roomy, key: 'text-5xl', display: 72, sum: 'text-2xl h-8', top: 'h-28' }
  if (keyHeight >= 90) return { ...roomy, key: 'text-4xl', display: 60, sum: 'text-xl h-7', top: 'h-24' }
  if (keyHeight >= 40) return { ...roomy, key: 'text-3xl', display: 48, sum: 'text-lg h-6', top: 'h-20' }
  // A short screen (the 2.8" and 4.2" CrowPanels, a watch, a 5.79" strip):
  // every row on it, the 0 . = row included, which fell off the bottom.
  return { pad: 'p-2', padPx: 8, gap: 'gap-1', keyGap: 'gap-1', key: 'text-xl', display: 30, sum: 'text-sm h-4', top: 'h-14' }
}

// The display's digits as large as the whole number fits its width, never
// cut short: a narrow screen (a watch, a round panel's arc above the keys)
// gets smaller digits, not "222...". A digit of the built-in face is under
// 0.6 of its size.
const TEXT_SIZES = [
  ['text-8xl', 96], ['text-7xl', 72], ['text-6xl', 60], ['text-5xl', 48], ['text-4xl', 36],
  ['text-3xl', 30], ['text-2xl', 24], ['text-xl', 20], ['text-lg', 18], ['text-base', 16],
]
const fitText = (text, width, largest) => {
  let fits = 'text-base'
  for (const [name, px] of TEXT_SIZES) {
    if (px > largest) continue
    fits = name
    if (text.length * px * 0.6 <= width) break
  }
  return fits
}

const formatNumber = (n) => {
  if (!isFinite(n)) return 'Error'
  const s = String(parseFloat(n.toPrecision(9)))
  return s.length > 10 ? n.toExponential(3) : s
}

const press = (key) => {
  if (key >= '0' && key <= '9') {
    display = fresh || display === '0' ? key : display.length < 9 ? display + key : display
    fresh = false
  } else if (key === '.') {
    if (fresh) display = '0.'
    else if (!display.includes('.')) display += '.'
    fresh = false
  } else if (key === '⌫') {
    // Typed only: the last digit goes, while the number is still being typed.
    if (!fresh) {
      display = display.slice(0, -1)
      if (display === '' || display === '-' || display === '-0') display = '0'
    }
  } else if (key === 'C') {
    display = '0'; acc = null; op = null; fresh = true; lastOp = null; lastArg = null
  } else if (key === '±') {
    if (display !== '0') display = display.startsWith('-') ? display.slice(1) : '-' + display
  } else if (key === '%') {
    display = formatNumber(parseFloat(display) / 100); fresh = true
  } else if (key === '=') {
    if (op && acc !== null) {
      lastOp = op; lastArg = parseFloat(display)
      display = formatNumber(ops[op](acc, lastArg))
    } else if (lastOp) {
      display = formatNumber(ops[lastOp](parseFloat(display), lastArg))
    }
    acc = null; op = null; fresh = true
  } else {
    if (op && acc !== null && !fresh) display = formatNumber(ops[op](acc, parseFloat(display)))
    acc = parseFloat(display); op = key; fresh = true
  }
  rememberSum()
  showSum()
}

// What a typed key is on the calculator (a keyDown's `key`, as the frame's
// keyboard layout gives it).
const TYPED = {
  '+': '+', '-': '−', '−': '−', '*': '×', 'x': '×', 'X': '×', '×': '×', '/': '÷', '÷': '÷',
  '=': '=', 'Enter': '=', '.': '.', ',': '.', '%': '%', 'F9': '±', '±': '±',
  'Backspace': '⌫', 'Escape': 'C', 'Delete': 'C', 'Clear': 'C', 'c': 'C', 'C': 'C',
}
const typedKey = (payload) => {
  if (!payload || payload.ctrl || payload.alt || payload.meta) return null
  const key = payload.key || ''
  if (key.length === 1 && key >= '0' && key <= '9') return key
  return TYPED[key] || null
}

// A key typed on a keyboard. One the calculator has is its own (true: drawn
// again, and no Tab ring's Enter or Escape); Tab and the rest stay the keys'.
// A key held down repeats only Backspace.
export function onEvent(app, context) {
  if (context.event !== 'keyDown') return false
  const key = typedKey(context.payload)
  if (!key) return false
  if (context.payload.repeat && key !== '⌫') return true
  recallSum()
  press(key)
  return true
}

const tone = (t, key) => {
  if (key in ops || key === '=') return t.op
  if (key === 'C' || key === '±' || key === '%') return t.fn
  return t.digit
}

const Key = ({ size, tone, k }) => (
  <div className={`flex-1 rounded-2xl flex items-center justify-center ${size} ${tone}`}
    onClick={() => press(k)}>{k}</div>
)

// An operator key, lit while it waits for its second number.
const OpKey = memo(({ size, t, k }) => <Key size={size} tone={lit[k].value ? t.lit : t.op} k={k} />)

const button = (t, s, key) =>
  key in lit ? <OpKey size={s.key} t={t} k={key} /> : <Key size={s.key} tone={tone(t, key)} k={key} />

const Screen = memo(({ top, sum, size, w, t }) => (
  <div className={`flex flex-col items-end justify-end px-3 ${top}`}>
    <span className={`${sum} ${t.sum}`}>{sumLine.value}</span>
    <span className={`${fitText(shown.value, w, size)} truncate ${t.display}`}>{shown.value}</span>
  </div>
))

// On a round panel the keys are round too, in five rows inside the circle,
// the display in the arc above them: every row as wide as its chord allows.
const RoundKey = ({ x, y, w, d, tone, k }) => (
  <div className={`absolute left-[${x}px] top-[${y}px] w-[${w}px] h-[${d}px] rounded-full flex items-center justify-center text-2xl ${tone}`}
    onClick={() => press(k)}>{k}</div>
)
const RoundOpKey = memo(({ x, y, w, d, t, k }) => <RoundKey x={x} y={y} w={w} d={d} tone={lit[k].value ? t.lit : t.op} k={k} />)

const RoundScreen = memo(({ x, y, w, t }) => (
  <div className={`absolute left-[${x}px] top-[${y}px] w-[${w}px] flex flex-col items-center`}>
    <span className={`text-lg h-6 ${t.sum}`}>{sumLine.value}</span>
    <span className={`${fitText(shown.value, w - 8, 48)} truncate ${t.display}`}>{shown.value}</span>
  </div>
))

const roundCalculator = (t, W, H) => {
  const cx = W / 2, cy = H / 2
  const R = Math.min(W, H) / 2 - 12
  const d = Math.round(R * 0.25)
  const gap = Math.round(d * 0.12)
  const bottom = Math.round(R * 0.75)
  const top = bottom - 5 * d - 4 * gap
  // One column spacing for every row, the widest the narrowest row allows.
  const far = Math.max(Math.abs(top), Math.abs(bottom))
  const chord = 2 * Math.sqrt(Math.max(0, R * R - far * far))
  const gx = Math.round(Math.max(gap, Math.min(d * 0.5, (chord - 4 * d) / 3)))
  const width = 4 * d + 3 * gx
  const keys = []
  const all = [...rows, ['0', '.', '=']]
  all.forEach((row, i) => {
    const y = top + i * (d + gap)
    let x = Math.round(cx - width / 2)
    for (const key of row) {
      const w = key === '0' ? 2 * d + gx : d
      keys.push(key in lit
        ? <RoundOpKey x={x} y={Math.round(cy + y)} w={w} d={d} t={t} k={key} />
        : <RoundKey x={x} y={Math.round(cy + y)} w={w} d={d} tone={tone(t, key)} k={key} />)
      x += w + gx
    }
  })
  // The display: 72 px above the keys, as wide as the circle is there.
  const screenTop = top - gap - 72
  const sw = Math.floor(2 * Math.sqrt(Math.max(0, R * R - (screenTop + 24) * (screenTop + 24))))
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <RoundScreen x={Math.round(cx - sw / 2)} y={Math.round(cy + screenTop)} w={sw} t={t} />
      {keys}
    </div>
  )
}

export function get(app, context) {
  recallSum()
  const t = themeOf(app)
  if (context?.round === true) return roundCalculator(t, context.imageWidth, context.imageHeight)
  // The canvas's height, already turned with the frame (app.frame is the
  // panel's size before the turn).
  const turned = (app.frame.rotate || 0) % 180 !== 0
  const H = context?.imageHeight ?? (turned ? app.frame.width : app.frame.height)
  const W = context?.imageWidth ?? (turned ? app.frame.height : app.frame.width)
  // A strip much wider than tall (the CrowPanel 5.79"): the display beside
  // the keys, each with the whole height.
  const strip = W >= H * 2
  // On a strip the display has the whole height beside the keys: its digits
  // as large as that allows.
  const s = strip ? { ...sizes(H), display: Math.min(96, Math.round(H * 0.3)), sum: 'text-lg h-6' } : sizes(H)
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the keys fill the panel to its
  // corners, so the page's padding is at least what keeps them clear.
  const extra = Math.max(0, Math.ceil((context?.cornerRadius || 0) * 0.35) - s.padPx)
  const pad = extra ? `p-[${s.padPx + extra}px]` : s.pad
  // The last row is two halves with the rows' gap between them: a half is
  // exactly two keys and a gap, so 0 spans two columns and . and = line up.
  const keys = (
    <div className={`flex-1 flex flex-col ${s.keyGap}`}>
      {rows.map((row) => (
        <div className={`flex-1 flex ${s.keyGap}`}>{row.map((key) => button(t, s, key))}</div>
      ))}
      <div className={`flex-1 flex ${s.keyGap}`}>
        <div className="flex-1 flex">{button(t, s, '0')}</div>
        <div className={`flex-1 flex ${s.keyGap}`}>{button(t, s, '.')}{button(t, s, '=')}</div>
      </div>
    </div>
  )
  if (strip) {
    const screenW = Math.round(W * 0.38)
    return (
      <div className={`flex flex-row ${s.gap} ${pad} ${t.page}`}>
        <div className={`flex flex-col justify-end w-[${screenW}px]`}>
          <Screen top="flex-1" sum={s.sum} size={s.display} w={screenW - 24} t={t} />
        </div>
        {keys}
      </div>
    )
  }
  return (
    <div className={`flex flex-col ${s.gap} ${pad} ${t.page}`}>
      <Screen top={s.top} sum={s.sum} size={s.display} w={W - 56 - 2 * extra} t={t} />
      {keys}
    </div>
  )
}
