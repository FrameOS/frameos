// @name Checkers
// @background #efe6d4
// @refresh 3600
// Checkers (English draughts) on a touch screen, against the computer or a
// second player. Tap one of your pieces to see where it can go, then tap the
// square to move there; a jump goes as far as it can by itself. On a frame's
// buttons Next walks the pieces that can move and Action picks one; Next then
// walks to its squares and Action moves there. Men move forward, kings both
// ways, a man reaching the far row is crowned. Jumps are compulsory unless
// the settings say otherwise. The game in progress is kept in the scene's
// state, so it outlasts a restart.
import { DRAW, chooseMove, count, legalMoves, newGame, play, readGame, remember, undo } from './logic'

// High contrast where the panel shows no color (black and white, greys), or
// when the scene's Contrast setting asks for it.
const highContrast = (app) => {
  const mode = app.state.contrast || 'auto'
  return mode === 'high' || (mode === 'auto' && app.frame.color === false)
}

// Solid inks where the panel is colour e-paper, when the Contrast setting is Auto.
const inkPaper = (app) => (app.state.contrast || 'auto') === 'auto' && app.frame.paper === true && app.frame.color !== false

const THEMES = {
  color: {
    page: 'bg-[#efe6d4] text-[#2f2a24]',
    muted: 'text-[#7c705f]',
    title: 'text-[#2f4a3a]',
    status: 'bg-[#2f4a3a] text-white',
    button: 'bg-[#e0d4bd] text-[#2f2a24] active:bg-[#d2c4a8]',
    buttonOff: 'bg-[#e8e0d0] text-[#b2a690]',
    primary: 'bg-[#a8432f] text-white active:bg-[#8a3424]',
    card: 'bg-[#fbf7ef] border-4 border-[#2f4a3a] text-[#2f2a24]',
    // The board's own colors (SVG fills).
    light: '#ebdfc4',
    dark: '#5b7f62',
    frame: '#3b4a3c',
    pieces: {
      1: { fill: '#b03a2a', rim: '#6e2016', ring: '#d8705e', crown: '#f1cf63' },
      [-1]: { fill: '#2a2e33', rim: '#0f1113', ring: '#5c636b', crown: '#f1cf63' },
    },
    pick: '#f2c94c',
    lastMove: '#f2c94c',
    names: { 1: 'Red', [-1]: 'Black' },
  },
  // Colour e-paper (a Spectra's six inks), when the Contrast setting is Auto:
  // solid inks alone, green and white squares, red and black pieces.
  ink: {
    page: 'bg-white text-black',
    muted: 'text-black',
    title: 'text-black',
    status: 'bg-black text-white',
    button: 'bg-white text-black border-2 border-black',
    buttonOff: 'bg-white text-black line-through',
    primary: 'bg-[#cc0000] text-white',
    card: 'bg-white border-4 border-black text-black',
    light: '#ffffff',
    dark: '#006b2e',
    frame: '#000000',
    pieces: {
      1: { fill: '#cc0000', rim: '#000000', ring: '#000000', crown: '#ffff00' },
      [-1]: { fill: '#000000', rim: '#000000', ring: '#ffffff', crown: '#ffff00' },
    },
    pick: '#ffff00',
    lastMove: '#ffff00',
    names: { 1: 'Red', [-1]: 'Black' },
  },
  high: {
    page: 'bg-white text-black',
    muted: 'text-black',
    title: 'text-black',
    status: 'bg-black text-white',
    button: 'bg-white text-black border-2 border-black',
    buttonOff: 'bg-white text-black',
    primary: 'bg-black text-white',
    card: 'bg-white border-4 border-black text-black',
    light: '#ffffff',
    dark: '#000000',
    frame: '#000000',
    pick: '#ffffff',
    lastMove: '#ffffff',
    names: { 1: 'White', [-1]: 'Black' },
  },
}

const settings = (app) => ({
  versus: app.state.mode !== 'two',
  level: ['easy', 'medium', 'hard', 'expert'].indexOf(app.state.difficulty) >= 0 ? app.state.difficulty : 'medium',
  mandatory: app.state.forcedJumps !== false && app.state.forcedJumps !== 'false',
  hints: app.state.hints !== false && app.state.hints !== 'false',
  first: app.state.first === 'top' ? -1 : 1,
})

// Against the computer you are the bottom side and it plays the top.
const COMPUTER = -1

const save = (game) => frameos.setState('game', game)

/** The computer's reply, when it is its turn. */
const computerMoves = (game, s) => {
  if (!s.versus || game.winner || game.turn !== COMPUTER) return false
  const started = Date.now()
  const found = chooseMove(game.board, game.turn, s.mandatory, s.level, game)
  const reply = found.move
  if (!reply) return false
  frameos.log(`checkers: computer (${s.level}) replied in ${Date.now() - started} ms, ${found.nodes} positions, depth ${found.depth}`)
  play(game, reply, s.mandatory)
  return true
}

const loadGame = (app, s) => {
  const kept = readGame(app.state.game)
  if (kept) {
    // It is the computer's turn: a new game it starts, or the mode just changed.
    if (computerMoves(kept, s)) save(kept)
    return kept
  }
  const game = newGame(s.first, Date.now() % 2147483647)
  computerMoves(game, s)
  save(game)
  return game
}

const copyOf = (game) => readGame(JSON.parse(JSON.stringify(game)))

const startOver = (app, game) => {
  const s = settings(app)
  frameos.remember('confirm', false)
  frameos.remember('sel', -1)
  const fresh = newGame(s.first, (Date.now() ^ (game.seed * 7919)) % 2147483647)
  computerMoves(fresh, s)
  save(fresh)
}

const askNewGame = (app, game) => {
  if (game.plies === 0 || game.winner) startOver(app, game)
  else frameos.remember('confirm', true)
}

const takeBack = (app, game): boolean => {
  const g = copyOf(game)
  if (!undo(g)) return false
  // Against the computer, go back to a position where it is your move.
  if (settings(app).versus && g.turn === COMPUTER && g.history.length) undo(g)
  frameos.remember('sel', -1)
  save(g)
  return true
}

/** A tap on square `sq`: pick a piece of yours, or move the picked one there. */
const tapSquare = (app, game, sq) => {
  const s = settings(app)
  if (game.winner || frameos.recall('confirm')) return
  if (s.versus && game.turn === COMPUTER) return
  const moves = legalMoves(game.board, game.turn, s.mandatory)
  const sel = frameos.recall('sel') ?? -1
  frameos.remember('note', '')
  if (game.board[sq] * game.turn > 0) {
    const movable = moves.some((m) => m.from === sq)
    if (!movable) {
      frameos.remember('sel', -1)
      const mustJump = s.mandatory && moves.length > 0 && moves[0].caps.length > 0
      frameos.remember('note', mustJump ? 'You must jump: pick a ringed piece' : 'That piece cannot move')
      return
    }
    frameos.remember('sel', sel === sq ? -1 : sq)
    return
  }
  // Of the moves of the picked piece ending here, the one that takes the most.
  let chosen = null
  for (const m of moves) if (m.from === sel && m.to === sq && (!chosen || m.caps.length > chosen.caps.length)) chosen = m
  if (!chosen) {
    frameos.remember('sel', -1)
    return
  }
  const g = copyOf(game)
  remember(g)
  play(g, chosen, s.mandatory)
  computerMoves(g, s)
  frameos.remember('sel', -1)
  save(g)
}

// What each square shows, one signal a square, and the status line, the
// tallies and the Undo button: a tap runs only what reads them, not get().
// The game itself stays in the scene's `game` field.
const looks = Array.from({ length: 64 }, () => signal(''))
const status = signal('')
const pieces = { 1: signal(0), [-1]: signal(0) }
const kings = { 1: signal(0), [-1]: signal(0) }
const canUndo = signal(false)
// The squares the keys walk (docs/jsx-ui.md "Keys"): the pieces that can move,
// and right after the picked one the squares it can go to, each an element
// with its own onClick, as a list "sq,sq,...". `choiceAt` is the same set,
// for the board's own handler of a finger.
const choices = signal('')
let choiceAt = new Set()

// Every signal from the kept game and the selection, and what get() needs of
// the same reading.
const show = (app, game) => {
  const s = settings(app)
  const t = highContrast(app) ? THEMES.high : inkPaper(app) ? THEMES.ink : THEMES.color
  const confirm = !!frameos.recall('confirm')
  const sel = frameos.recall('sel') ?? -1
  const cursor = frameos.recall('keys') ? frameos.recall('cursor') ?? 46 : -1

  const yourTurn = !game.winner && !(s.versus && game.turn === COMPUTER)
  const moves = yourTurn ? legalMoves(game.board, game.turn, s.mandatory) : []
  const mustJump = s.mandatory && moves.length > 0 && moves[0].caps.length > 0
  // A square's look: its piece, then how many last-move outlines, a ring for
  // a piece that must jump, the picked ring, the stops of a jump on its way
  // and the move hints it holds (drawn as often as the moves name it), and
  // the keyboard's cursor.
  const marks = new Array(64).fill(0)
  const stops = new Array(64).fill(0)
  const targets = new Array(64).fill(0)
  const jumpers = new Array(64).fill(0)
  for (const m of game.last) for (const sq of [m.from, m.to]) marks[sq]++
  if (s.hints && sel >= 0) {
    for (const mv of moves) {
      if (mv.from !== sel) continue
      targets[mv.to]++
      // Where a jump of the picked piece lands on its way.
      for (const sq of mv.path.slice(0, -1)) stops[sq]++
    }
  }
  if (s.hints && mustJump && sel < 0) for (const m of moves) jumpers[m.from] = 1
  const walk = []
  if (!confirm) {
    for (const m of moves) if (!walk.includes(m.from)) walk.push(m.from)
    walk.sort((a, b) => a - b)
    const at = walk.indexOf(sel)
    if (at >= 0) {
      const to = []
      for (const m of moves) if (m.from === sel && !to.includes(m.to)) to.push(m.to)
      walk.splice(at + 1, 0, ...to.sort((a, b) => a - b))
    }
  }
  choices.value = walk.join(',')
  choiceAt = new Set(walk)
  for (let sq = 0; sq < 64; sq++) {
    looks[sq].value = [game.board[sq], marks[sq], jumpers[sq], sel === sq ? 1 : 0, stops[sq], targets[sq], cursor === sq ? 1 : 0].join(',')
  }

  let line
  let detail = `${Math.ceil(game.plies / 2)} moves played.`
  if (game.winner === DRAW) {
    line = 'Draw'
    detail = '40 moves each without a jump or a man moving.'
  } else if (game.winner) line = s.versus ? (game.winner === 1 ? 'You win!' : 'The computer wins') : `${t.names[game.winner]} wins!`
  else if (s.versus) line = mustJump ? 'Your move: you must jump' : 'Your move'
  else line = `${t.names[game.turn]} to move${mustJump ? ': must jump' : ''}`
  const note = !game.winner ? frameos.recall('note') || '' : ''
  if (note) line = note
  status.value = line

  for (const side of [1, -1]) {
    const n = count(game.board, side)
    pieces[side].value = n.men + n.kings
    kings[side].value = n.kings
  }
  canUndo.value = game.history.length > 0 && !confirm
  return { s, t, confirm, status: line, detail }
}

// A tap: the game as it is kept at this moment (never one a handler of an earlier render
// held), changed by `act`. A card over the board (New game?, the result)
// comes or goes only with a whole get(): a tap that shows or hides one sets
// no signal.
const tap = (app, act) => {
  const covered = (game) => !!frameos.recall('confirm') || !!game.winner
  const before = covered(loadGame(app, settings(app)))
  act(loadGame(app, settings(app)))
  const game = loadGame(app, settings(app))
  if (!before && !covered(game)) show(app, game)
}

// A keyboard on a Pi: arrows move a cursor, Enter or space taps it. Tab puts
// the cursor away and walks the keys' ring (docs/jsx-ui.md "Keys"), whose
// Enter is the ringed element's.
export function onEvent(app, context) {
  const s = settings(app)
  const game = loadGame(app, s)
  const p = context.payload || {}
  // The frame's back closes the "New game?" question, else takes back a
  // move; with nothing to take back it is the frame's.
  if (context.event === 'back') {
    if (frameos.recall('confirm')) {
      frameos.remember('confirm', false)
      return true
    }
    return takeBack(app, game)
  }
  if (context.event !== 'keyDown' || p.ctrl || p.alt || p.meta) return false
  const key = String(p.key || '')
  if (frameos.recall('confirm')) {
    if ((key === 'Enter' && frameos.recall('keys')) || key === 'y') startOver(app, game)
    else if (key === 'Escape' || key === 'n') frameos.remember('confirm', false)
    else return false
    return true
  }
  if (key === 'Tab') {
    if (frameos.recall('keys')) frameos.remember('keys', false)
    return false
  }
  const cursor = frameos.recall('cursor') ?? 46
  const moves = { ArrowUp: -8, ArrowDown: 8, ArrowLeft: -1, ArrowRight: 1 }
  if (key in moves) {
    const next = cursor + moves[key]
    const ok = next >= 0 && next < 64 && !(key === 'ArrowLeft' && (cursor & 7) === 0) && !(key === 'ArrowRight' && (cursor & 7) === 7)
    frameos.remember('cursor', ok ? next : cursor)
    frameos.remember('keys', true)
    return true
  }
  if ((key === 'Enter' && frameos.recall('keys')) || key === ' ') {
    frameos.remember('keys', true)
    tapSquare(app, game, cursor)
    return true
  }
  if (key === 'u' || key === 'Backspace') {
    takeBack(app, game)
    return true
  }
  if (key === 'n') {
    askNewGame(app, game)
    return true
  }
  return false
}

// A crown (Material Design Icons' "crown"), in a 24 box.
const CROWN = 'M5 16 3 5l5.5 5L12 4l3.5 6L21 5l-2 11H5m14 3c0 .6-.4 1-1 1H6c-.6 0-1-.4-1-1v-1h14v1z'

/** One piece on the board, centred on (cx, cy). */
const Piece = ({ value, cx, cy, s, hc, t }) => {
  const side = value > 0 ? 1 : -1
  const king = value === 2 || value === -2
  const r = s * 0.4
  const crownScale = (s * 0.5) / 24
  const crown = (color) =>
    king ? (
      <g transform={`translate(${cx - s * 0.25} ${cy - s * 0.26}) scale(${crownScale})`}>
        <path d={CROWN} fill={color} />
      </g>
    ) : null
  if (hc) {
    // On black squares: white pieces solid white, black pieces black with a
    // thin white rim, so the two never look alike.
    if (side === 1) {
      return (
        <g>
          <circle cx={cx} cy={cy} r={r} fill="#ffffff" />
          {crown('#000000')}
        </g>
      )
    }
    return (
      <g>
        <circle cx={cx} cy={cy} r={r} fill="#ffffff" />
        <circle cx={cx} cy={cy} r={r - s * 0.04} fill="#000000" />
        {crown('#ffffff')}
      </g>
    )
  }
  const c = t.pieces[side]
  return (
    <g>
      <circle cx={cx} cy={cy + s * 0.03} r={r} fill={c.rim} />
      <circle cx={cx} cy={cy} r={r} fill={c.fill} stroke={c.rim} strokeWidth={s * 0.03} />
      <circle cx={cx} cy={cy} r={r * 0.68} fill="none" stroke={c.ring} strokeWidth={s * 0.035} />
      {crown(c.crown)}
    </g>
  )
}

const repeat = (n, draw) => Array.from({ length: n }, draw)

// One square, from its look, in the order the board paints: the dark square,
// the last moves' outlines, the rings, the piece, the stops, the hints and
// the cursor. Nothing drawn on a square reaches past it.
const Square = memo(({ sq, s, hc, t }) => {
  const [piece, marks, jumper, picked, stops, targets, cursor] = looks[sq].value.split(',').map(Number)
  const x = (sq & 7) * s
  const y = (sq >> 3) * s
  const ring = (width) => (
    <rect x={x + width / 2} y={y + width / 2} width={s - width} height={s - width} fill="none" stroke={t.pick} strokeWidth={width} />
  )
  return (
    <g>
      {((sq >> 3) + (sq & 7)) % 2 === 1 ? <rect x={x} y={y} width={s} height={s} fill={t.dark} /> : null}
      {repeat(marks, () => (
        <rect x={x + s * 0.06} y={y + s * 0.06} width={s * 0.88} height={s * 0.88}
          fill="none" stroke={t.lastMove} strokeWidth={s * 0.035} strokeDasharray={`${s * 0.12} ${s * 0.08}`} />
      ))}
      {jumper ? ring(s * 0.05) : null}
      {picked ? ring(s * 0.09) : null}
      {piece ? <Piece value={piece} cx={x + s / 2} cy={y + s / 2} s={s} hc={hc} t={t} /> : null}
      {repeat(stops, () => (
        <circle cx={x + s / 2} cy={y + s / 2} r={s * 0.1} fill="none" stroke={t.pick} strokeWidth={s * 0.04} />
      ))}
      {repeat(targets, () => (
        <circle cx={x + s / 2} cy={y + s / 2} r={s * 0.17} fill={hc ? '#000000' : t.pick} stroke={hc ? '#ffffff' : '#3b3a2a'} strokeWidth={s * 0.05} />
      ))}
      {cursor ? (
        <rect x={x + s * 0.02} y={y + s * 0.02} width={s * 0.96} height={s * 0.96} fill="none"
          stroke={hc ? '#ffffff' : '#1d4ed8'} strokeWidth={s * 0.04} strokeDasharray={`${s * 0.06} ${s * 0.06}`} />
      ) : null}
    </g>
  )
})

const Board = ({ px, hc, t }) => {
  const s = px / 8
  const squares = []
  for (let sq = 0; sq < 64; sq++) squares.push(<Square sq={sq} s={s} hc={hc} t={t} />)
  return (
    <svg viewBox={`0 0 ${px} ${px}`} width={px} height={px}>
      <rect width={px} height={px} fill={t.light} />
      {squares}
    </svg>
  )
}

// The squares the keys walk, over the board: each a square-sized element
// with its own onClick, so Next rings it and Action (or a finger) plays it.
const Choices = memo(({ s, app }) => (
  <div className="absolute left-0 top-0 w-full h-full">
    {choices.value ? choices.value.split(',').map(Number).map((sq) => (
      <div className={`absolute left-[${(sq & 7) * s}px] top-[${(sq >> 3) * s}px] w-[${s}px] h-[${s}px]`}
        onClick={() => tap(app, (game) => tapSquare(app, game, sq))} />
    )) : null}
  </div>
))

// A side's pieces: a disc, how many, and (with room) whose and their kings.
const Tally = memo(({ side, compact, font, hc, t, name }) => {
  const n = pieces[side].value
  const k = kings[side].value
  return (
    <div className="flex items-center gap-2">
      <svg viewBox="0 0 24 24" className={`w-[${font * 1.3}px] h-[${font * 1.3}px]`}>
        {hc ? (
          side === 1 ? (
            <circle cx={12} cy={12} r={10} fill="#ffffff" stroke="#000000" strokeWidth={2} />
          ) : (
            <circle cx={12} cy={12} r={10} fill="#000000" />
          )
        ) : (
          <circle cx={12} cy={12} r={10} fill={t.pieces[side].fill} stroke={t.pieces[side].rim} strokeWidth={2} />
        )}
      </svg>
      <span className={`text-[${font}px] font-bold`}>{n}</span>
      {compact ? null : <span className={`text-[${Math.round(font * 0.75)}px] ${t.muted}`}>{name}</span>}
      {k && !compact ? <span className={`text-[${Math.round(font * 0.75)}px] ${t.muted}`}>{`${k} ${k === 1 ? 'king' : 'kings'}`}</span> : null}
    </div>
  )
})

const WideStatus = memo(({ font, pad, t }) => (
  <div className={`rounded-xl px-[${Math.round(pad * 1.3)}px] py-[${pad}px] text-[${font}px] font-bold leading-tight line-clamp-2 ${t.status}`}>{status.value}</div>
))
const NarrowStatus = memo(({ font, t }) => (
  <div className={`flex-1 min-w-0 rounded-xl px-3 h-full flex items-center text-[${font}px] font-bold truncate ${t.status}`}>{status.value}</div>
))
const UndoButton = memo(({ app, buttonH, font, t }) => (
  <div className={`flex-1 h-[${buttonH}px] rounded-xl flex items-center justify-center text-[${font}px] font-bold ${canUndo.value ? t.button : t.buttonOff}`}
    onClick={() => tap(app, (game) => takeBack(app, game))}>
    Undo
  </div>
))

// A round panel (only the circle inside the square shows): the board in the
// square inside the circle, whose move it is in the arc above, each side's
// pieces in the arcs left and right of it, Undo and New game in the arc below.
const roundRoom = (W: number, H: number) => {
  const r = Math.min(W, H) / 2
  const side = Math.floor((r - 12) * Math.SQRT2)
  // How wide a row may be whose far edge is dy px from the centre.
  const chord = (dy: number) => Math.floor(2 * Math.sqrt(Math.max(0, (r - 12) * (r - 12) - dy * dy)))
  return { side, x0: (W - side) >> 1, y0: (H - side) >> 1, chord }
}
const RoundStatus = memo(({ w, font, t }) => (
  <div className={`max-w-[${w}px] rounded-xl px-3 py-1 text-[${font}px] font-bold truncate ${t.status}`}>{status.value}</div>
))
// One side's pieces, stacked to fit the arc beside the board.
const RoundTally = memo(({ side, font, hc, t }) => (
  <div className="flex flex-col items-center gap-1">
    <svg viewBox="0 0 24 24" className={`w-[${Math.round(font * 1.3)}px] h-[${Math.round(font * 1.3)}px]`}>
      {hc ? (
        side === 1 ? (
          <circle cx={12} cy={12} r={10} fill="#ffffff" stroke="#000000" strokeWidth={2} />
        ) : (
          <circle cx={12} cy={12} r={10} fill="#000000" />
        )
      ) : (
        <circle cx={12} cy={12} r={10} fill={t.pieces[side].fill} stroke={t.pieces[side].rim} strokeWidth={2} />
      )}
    </svg>
    <span className={`text-[${font}px] font-bold leading-none`}>{pieces[side].value}</span>
    {kings[side].value ? <span className={`text-[${Math.max(14, Math.round(font * 0.7))}px] leading-none ${t.muted}`}>{`${kings[side].value}K`}</span> : null}
  </div>
))

export function get(app, context) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const round = context.round === true
  const hc = highContrast(app)
  const game = loadGame(app, settings(app))
  const { s, t, confirm, status, detail } = show(app, game)

  const name = (side) => (s.versus ? (side === 1 ? 'You' : 'Computer') : t.names[side])

  const m = Math.round(Math.min(W, H) * 0.04)
  // The frame around the board.
  const fr = Math.round(m / 2)
  const wide = W >= H * 1.2
  // A tall screen has room for the name over the status.
  const titled = !wide && H >= W * 1.4
  const headerH = wide ? 0 : Math.round(Math.max(48, H * 0.09))
  const titleH = titled ? Math.round(H * 0.08) : 0
  const footH = wide ? 0 : Math.round(Math.max(52, Math.min(H * 0.1, 88)))
  const board = Math.floor(((round ? roundRoom(W, H).side : wide ? Math.min(H - 2 * m, (W - 3 * m) * 0.64) : Math.min(W - 2 * m, H - headerH - titleH - footH - (titled ? 5 : 4) * m)) - 2 * fr) / 8) * 8
  const outer = board + 2 * fr
  const panelW = wide ? W - outer - 3 * m : W - 2 * m
  const subtitle = s.versus ? `Against the computer, ${s.level}` : 'Two players'

  // Beside the board on a wide panel, top to bottom: the name, the status,
  // each side's pieces and the buttons, the type as big as the column's width
  // and its height take. Undo goes over New game where the two side by side
  // would not fit their words, and a short column leaves the subtitle out and
  // puts the two tallies on one line.
  const colH = H - 2 * m
  const start = Math.round(Math.max(16, Math.min(wide ? panelW * 0.075 : W * 0.045, 40)))
  const stackedAt = (f) => panelW < 2 * Math.round(5.76 * f) + 12
  const buttonAt = (f) => Math.round(Math.max(wide && colH < 320 ? 34 : 48, Math.min(f * 2.4, 96)))
  const titleAt = (f) => Math.min(Math.round(f * 2), Math.floor(panelW / 4.6))
  const statusPad = (f) => Math.round(Math.min(12, f * 0.5))
  const colNeed = (f, short) => {
    const sub = short ? 0 : Math.round(f * 0.75 * 1.3) * Math.ceil((subtitle.length * 0.5 * f * 0.75) / panelW)
    const tallies = short ? Math.round(f * 1.3) : 2 * Math.round(f * 1.3) + 8
    const buttons = stackedAt(f) ? 2 * buttonAt(f) + 8 : buttonAt(f)
    return titleAt(f) + sub + 2 * Math.round(f * 1.25) + 2 * statusPad(f) + tallies + buttons + 36
  }
  let font = start
  let short = false
  if (wide) {
    while (font > 14 && colNeed(font, false) > colH) font--
    if (colNeed(font, false) > colH) {
      short = true
      font = start
      while (font > 12 && colNeed(font, true) > colH) font--
    }
  }
  const stacked = wide && stackedAt(font)
  const buttonH = buttonAt(font)

  const tally = (side, compact) => <Tally side={side} compact={compact} font={font} hc={hc} t={t} name={name(side)} />

  // A card over the board (New game?, the result), as wide as the board, its
  // type sized to it: its two buttons side by side where their words fit, one
  // over the other where not, and its line left out where the card would
  // not fit the board with it.
  const cardW = Math.round(board * 0.88)
  const cardPad = Math.round(Math.max(8, board * 0.05))
  const cardIn = cardW - 2 * cardPad - 8
  const cardFont = Math.max(12, Math.min(font, Math.round(board * 0.065)))
  const cardTitle = Math.max(cardFont + 2, Math.min(Math.round(board * 0.08), Math.floor(cardIn / 5.6)))
  const cardLine = Math.round(Math.max(Math.min(16, cardFont), board * 0.042))
  const cardButtonH = Math.round(Math.max(32, Math.min(buttonH, cardFont * 2.4)))
  const cardButtonPad = Math.round(cardFont * 0.9)
  const card = (title, line, labels, buttons) => {
    const side = (labels.join('').length * 0.62 * cardFont) + labels.length * 2 * cardButtonPad + 12 <= cardIn
    const lines = Math.ceil((String(line || '').length * 0.5 * cardLine) / cardIn)
    const need = 2 * cardPad + 8 + Math.round(cardTitle * 1.25) + 12 + (side ? cardButtonH : buttons.filter(Boolean).length * (cardButtonH + 8))
    const showLine = line && need + 12 + lines * Math.round(cardLine * 1.3) <= board
    return (
      <div className={`absolute left-0 top-0 w-[${outer}px] h-[${outer}px] flex items-center justify-center`}>
        <div className={`w-[${cardW}px] rounded-2xl p-[${cardPad}px] flex flex-col items-center gap-3 ${t.card}`}>
          <span className={`text-[${cardTitle}px] font-bold text-center leading-tight`}>{title}</span>
          {showLine ? <span className={`text-[${cardLine}px] text-center`}>{line}</span> : null}
          <div className={side ? 'flex gap-3' : 'flex flex-col w-full gap-2'}>{buttons}</div>
        </div>
      </div>
    )
  }
  const cardButton = (label, cls, onClick) => (
    <div className={`h-[${cardButtonH}px] px-[${cardButtonPad}px] rounded-xl flex items-center justify-center whitespace-nowrap text-[${cardFont}px] font-bold ${cls}`} onClick={onClick}>
      {label}
    </div>
  )
  let overlay = null
  if (confirm) {
    overlay = card('New game?', 'The game in progress will be lost.', ['Cancel', 'New game'], [
      cardButton('Cancel', t.button, () => frameos.remember('confirm', false)),
      cardButton('New game', t.primary, () => tap(app, (game) => startOver(app, game))),
    ])
  } else if (game.winner) {
    overlay = card(status, detail, game.history.length ? ['Undo', 'New game'] : ['New game'], [
      game.history.length ? cardButton('Undo', t.button, () => tap(app, (game) => takeBack(app, game))) : null,
      cardButton('New game', t.primary, () => tap(app, (game) => startOver(app, game))),
    ])
  }

  // A finger on the board where no element of the keys' walk is (an empty
  // square, a piece that cannot move): the square it lifts on. Not an
  // onClick, so the keys do not stop at the whole board; a square of the walk
  // takes its tap itself, and a card over the board its own.
  const boardUp = (e) => {
    const sq = Math.max(0, Math.min(7, Math.floor((e.localY / e.height) * 8))) * 8 + Math.max(0, Math.min(7, Math.floor((e.localX / e.width) * 8)))
    if (choiceAt.has(sq) || frameos.recall('confirm') || loadGame(app, settings(app)).winner) return false
    tap(app, (game) => tapSquare(app, game, sq))
  }
  const boardBox = (
    <div className={`relative w-[${outer}px] h-[${outer}px] shrink-0 p-[${fr}px] rounded-xl bg-[${t.frame}]`}>
      <div className={`relative w-[${board}px] h-[${board}px]`} onPointerUp={(e) => boardUp(e)}>
        <Board px={board} hc={hc} t={t} />
        <Choices s={board / 8} app={app} />
      </div>
      {overlay}
    </div>
  )

  const undoButton = <UndoButton app={app} buttonH={buttonH} font={font} t={t} />
  const newButton = (
    <div className={`flex-1 h-[${buttonH}px] rounded-xl flex items-center justify-center text-[${font}px] font-bold ${t.primary}`}
      onClick={() => tap(app, (game) => askNewGame(app, game))}>
      New game
    </div>
  )
  if (round) {
    const { x0, y0, chord } = roundRoom(W, H)
    const top = (H - outer) >> 1
    const sFont = Math.max(14, Math.min(font, Math.round(y0 * 0.24)))
    const bh = Math.max(36, Math.round(y0 * 0.52))
    const bTop = top + outer + Math.max(6, Math.round(y0 * 0.1))
    const bw = Math.floor((chord(bTop + bh - H / 2) - 10) / 2)
    // In the arc under the board New game may not fit its button: a size
    // smaller does, else New.
    const fitsNew = Math.floor((bw - 8) / 4.96)
    const bFont = Math.max(14, Math.min(font, Math.round(bh * 0.4), fitsNew >= 14 ? fitsNew : font))
    const newLabel = fitsNew >= 14 ? 'New game' : 'New'
    const tFont = Math.max(14, Math.min(font, Math.round(x0 * 0.26)))
    const beside = (left: boolean, who) => (
      <div className={`absolute ${left ? 'left-0' : 'right-0'} top-0 w-[${(W - outer) >> 1}px] h-[${H}px] flex items-center justify-center ${left ? 'pl-[10px]' : 'pr-[10px]'}`}>
        <RoundTally side={who} font={tFont} hc={hc} t={t} />
      </div>
    )
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <div className={`absolute left-0 top-0 w-[${W}px] h-[${top - Math.max(6, Math.round(y0 * 0.1))}px] flex items-end justify-center`}>
          <RoundStatus w={chord(H / 2 - y0 + sFont * 2)} font={sFont} t={t} />
        </div>
        {beside(true, COMPUTER)}
        {beside(false, 1)}
        <div className={`absolute left-[${(W - outer) >> 1}px] top-[${top}px]`}>{boardBox}</div>
        <div className={`absolute left-0 top-[${bTop}px] w-[${W}px] flex justify-center gap-[10px]`}>
          <div className={`flex w-[${bw}px]`}><UndoButton app={app} buttonH={bh} font={bFont} t={t} /></div>
          <div className={`w-[${bw}px] h-[${bh}px] rounded-xl flex items-center justify-center text-[${bFont}px] font-bold ${t.primary}`}
            onClick={() => tap(app, (game) => askNewGame(app, game))}>
            {newLabel}
          </div>
        </div>
      </div>
    )
  }

  if (wide) {
    return (
      <div className={`flex w-full h-full p-[${m}px] gap-[${m}px] items-center ${t.page}`}>
        {boardBox}
        <div className="flex-1 min-w-0 h-full flex flex-col justify-between gap-3">
          <div className="flex flex-col">
            <span className={`text-[${titleAt(font)}px] font-black leading-none ${t.title}`}>Checkers</span>
            {short ? null : <span className={`text-[${Math.round(font * 0.75)}px] ${t.muted}`}>{subtitle}</span>}
          </div>
          <WideStatus font={font} pad={statusPad(font)} t={t} />
          <div className={short ? 'flex gap-3' : 'flex flex-col gap-2'}>
            {tally(COMPUTER, short)}
            {tally(1, short)}
          </div>
          {stacked ? (
            <div className="flex flex-col gap-2">
              <div className="flex">{undoButton}</div>
              <div className="flex">{newButton}</div>
            </div>
          ) : (
            <div className="flex gap-3">
              {undoButton}
              {newButton}
            </div>
          )}
        </div>
      </div>
    )
  }
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the rows over and under the
  // board pad their ends. Where that leaves them little room (a watch) the
  // two tallies go one over the other and New game says New.
  const r = context.cornerRadius || 0
  const rowW = W - 2 * Math.max(m, Math.ceil(r * 0.6))
  const row = r ? `w-[${rowW}px]` : 'w-full'
  const cramped = r > 0 && rowW < 300
  const footNew = r && (rowW - 12) / 2 < 4.96 * font + 8 ? 'New' : null
  return (
    <div className={`flex flex-col w-full h-full p-[${m}px] gap-[${m}px] items-center justify-between ${t.page}`}>
      {titled ? (
        <div className={`flex ${row} h-[${titleH}px] items-end justify-between`}>
          <span className={`text-[${Math.round(titleH * 0.8)}px] font-black leading-none ${t.title}`}>Checkers</span>
          <span className={`flex-1 min-w-0 ml-4 text-right truncate text-[${Math.round(font * 0.75)}px] ${t.muted}`}>{s.versus ? s.level : 'Two players'}</span>
        </div>
      ) : null}
      <div className={`flex ${row} h-[${headerH}px] items-center gap-3`}>
        <NarrowStatus font={font} t={t} />
        {cramped ? (
          <div className="flex flex-col">
            {tally(COMPUTER, true)}
            {tally(1, true)}
          </div>
        ) : [tally(COMPUTER, true), tally(1, true)]}
      </div>
      {boardBox}
      <div className={`flex ${row} h-[${footH}px] gap-3`}>
        {undoButton}
        {footNew ? (
          <div className={`flex-1 h-[${buttonH}px] rounded-xl flex items-center justify-center text-[${font}px] font-bold ${t.primary}`}
            onClick={() => tap(app, (game) => askNewGame(app, game))}>
            {footNew}
          </div>
        ) : newButton}
      </div>
    </div>
  )
}
