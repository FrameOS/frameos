// @name Connect four
// @background #f4efe6
// @refresh 3600
// Connect four for a touch screen or a frame's keys: tap anywhere in a
// column (or walk to it with the keys and press OK) to drop a disc there.
// Play the computer (four levels) or a friend on the same frame. The game in
// progress and the score are kept on the frame.
import { COLS, ROWS, replay, bestMove } from './logic'
import { highContrast, inkPaper, canvasOf, Button, OptionsPage, Title, titleSize, textH, fitText, fitWidth, wordsW, withText, roundRoom, RimButton, SlidersGlyph } from './ui'

const THEMES = {
  color: {
    page: 'bg-[#f4efe6] text-[#1f2a37]',
    muted: 'text-[#5b6472]',
    button: 'bg-[#e4dccd] text-[#1f2a37] active:bg-[#d6ccb8]',
    primary: 'bg-[#1f3a5f] text-white active:bg-[#2b4c78]',
    on: 'bg-[#1f3a5f] text-white',
    off: 'bg-[#e4dccd] text-[#1f2a37]',
    banner: 'bg-[#1f3a5f] text-white',
    board: '#1f3a5f',
    boardEdge: '#162c49',
    hole: '#f4efe6',
    holeEdge: '#162c49',
    discs: ['', '#c8553d', '#e8b33a'],
    discEdge: ['', '#9c3f2c', '#b98a22'],
    mark: ['', '#f4efe6', '#1f3a5f'],
    names: ['', 'Red', 'Gold'],
    column: '',
  },
  // Colour e-paper: the six inks alone, a blue board on white paper.
  ink: {
    page: 'bg-white text-black',
    muted: 'text-black',
    button: 'bg-white text-black border-2 border-black',
    primary: 'bg-[#0033cc] text-white',
    on: 'bg-[#0033cc] text-white',
    off: 'bg-white text-black border-2 border-black',
    banner: 'bg-[#0033cc] text-white',
    board: '#0033cc',
    boardEdge: '#000000',
    hole: '#ffffff',
    holeEdge: '#000000',
    discs: ['', '#cc0000', '#ffff00'],
    discEdge: ['', '#000000', '#000000'],
    mark: ['', '#ffffff', '#000000'],
    names: ['', 'Red', 'Yellow'],
    // The column the keys are on: a yellow frame, which shows on the blue board.
    column: '#ffff00',
  },
  high: {
    page: 'bg-white text-black',
    muted: 'text-black',
    button: 'bg-white text-black border-2 border-black',
    primary: 'bg-black text-white',
    on: 'bg-black text-white',
    off: 'bg-white text-black border-2 border-black',
    banner: 'bg-black text-white',
    board: '#ffffff',
    boardEdge: '#000000',
    hole: '#ffffff',
    holeEdge: '#000000',
    discs: ['', '#000000', '#ffffff'],
    discEdge: ['', '#000000', '#000000'],
    mark: ['', '#ffffff', '#000000'],
    names: ['', 'Black', 'White'],
    column: '',
  },
}
const themeOf = (app) => (highContrast(app) ? THEMES.high : inkPaper(app) ? THEMES.ink : THEMES.color)

const OPTIONS = [
  { field: 'opponent', label: 'Opponent', options: [['computer', 'Computer'], ['human', 'Two players']] },
  { field: 'level', label: 'Computer level', options: [['easy', 'Easy'], ['medium', 'Medium'], ['hard', 'Hard'], ['expert', 'Expert']] },
  { field: 'starts', label: 'Who starts', options: [['you', 'You'], ['computer', 'Computer'], ['alternate', 'Take turns']] },
]

// The game in progress, kept in the scene's private `game` field so it
// outlasts a restart: the columns played and who went first.
type Game = { moves: number[]; first: number; counted?: boolean }
type Score = { p1: number; p2: number; draws: number }

const settingsOf = (app) => ({
  vsComputer: (app.state.opponent || 'computer') !== 'human',
  level: app.state.level || 'medium',
  starts: app.state.starts || 'you',
})

const loadGame = (app): Game => {
  const g = app.state.game
  if (g && Array.isArray(g.moves) && (g.first === 1 || g.first === 2)) return g
  return newGame(app, null)
}
const loadScore = (app): Score => {
  const s = app.state.score
  return s && typeof s === 'object' ? { p1: s.p1 || 0, p2: s.p2 || 0, draws: s.draws || 0 } : { p1: 0, p2: 0, draws: 0 }
}

// Player 1 is you against the computer. "Take turns" swaps who opens.
const newGame = (app, previous: Game | null): Game => {
  const { starts } = settingsOf(app)
  const first = starts === 'computer' ? 2 : starts === 'alternate' && previous ? 3 - previous.first : 1
  return { moves: [], first }
}

const save = (game: Game) => frameos.setState('game', game)

// Adds (or with -1 takes back) a finished game to the tally.
const count = (app, winner: number, by: number) => {
  const score = loadScore(app)
  if (winner === 1) score.p1 += by
  else if (winner === 2) score.p2 += by
  else if (winner === 3) score.draws += by
  frameos.setState('score', score)
}

// A disc into a column, if the game is on and the column has room. Against
// the computer only your discs come from here.
const drop = (app, col: number) => {
  const game = loadGame(app)
  const state = replay(game.moves, game.first)
  if (state.winner || col < 0 || col >= COLS || state.pos.heights[col] >= ROWS) return
  if (settingsOf(app).vsComputer && state.toMove !== 1) return
  game.moves = [...game.moves, col]
  save(settle(app, game))
}

// The computer's moves while it is its turn, and the score once a game ends.
const settle = (app, game: Game): Game => {
  const { vsComputer, level } = settingsOf(app)
  let state = replay(game.moves, game.first)
  if (vsComputer && !state.winner && state.toMove === 2) {
    const col = bestMove(state.pos, 2, level, Math.random)
    if (col >= 0) {
      game = { ...game, moves: [...game.moves, col] }
      state = replay(game.moves, game.first)
    }
  }
  if (state.winner && !game.counted) {
    count(app, state.winner, 1)
    game = { ...game, counted: true }
  }
  return game
}

// Back to your last turn against the computer, one disc with two players.
const undo = (app): boolean => {
  const game = loadGame(app)
  if (!game.moves.length) return false
  const { vsComputer } = settingsOf(app)
  const mover = (i: number) => (i % 2 === 0 ? game.first : 3 - game.first)
  const moves = game.moves.slice()
  if (game.counted) count(app, replay(moves, game.first).winner, -1)
  if (vsComputer) {
    while (moves.length && mover(moves.length - 1) === 2) moves.pop()
    if (moves.length) moves.pop()
  } else {
    moves.pop()
  }
  save({ moves, first: game.first })
  return true
}

const restart = (app) => {
  save(settle(app, newGame(app, loadGame(app))))
  frameos.remember('page', null)
}

// What each slot of the board shows, one signal a slot, and the lines beside
// it: a tap runs only the slots and lines that read what it changed, not
// get(). The game itself stays in the scene's `game` field.
const slots = Array.from({ length: COLS * ROWS }, () => signal(''))
const status = signal('')
const statusWho = signal(0)
const scoreText = signal('')
const over = signal(false)

// Every signal from the game and the score. A slot's look: "" a hole, "1" or
// "2" a disc, with "r" when it is in the winning four, "d" when it is the
// last disc played.
const show = (app, game: Game) => {
  const t = themeOf(app)
  const { vsComputer } = settingsOf(app)
  const state = replay(game.moves, game.first)
  for (let cell = 0; cell < COLS * ROWS; cell++) {
    const who = state.pos.cells[cell]
    slots[cell].value = !who ? '' : state.four.includes(cell) ? `${who}r` : cell === state.lastCell && !state.winner ? `${who}d` : `${who}`
  }
  const score = loadScore(app)
  const name = (who: number) => (vsComputer ? (who === 1 ? 'You' : 'Computer') : t.names[who])
  status.value =
    state.winner === 3 ? 'A draw'
    : state.winner ? (vsComputer ? (state.winner === 1 ? 'You win!' : 'The computer wins') : `${t.names[state.winner]} wins!`)
    : vsComputer ? 'Your turn' : `${t.names[state.toMove]} to play`
  statusWho.value = state.winner === 3 ? 0 : state.winner || state.toMove
  scoreText.value = `${name(1)} ${score.p1} · ${name(2)} ${score.p2}${score.draws ? ` · Draws ${score.draws}` : ''}`
  over.value = !!state.winner
}

// After a handler: what get() does first (the computer's move when it is its
// turn), then every signal, so the picture is the one a whole get() draws.
const refresh = (app) => {
  let game = loadGame(app)
  const settled = settle(app, game)
  if (settled !== game) {
    game = settled
    save(game)
  }
  show(app, game)
}

// Buttons and keys on frames without a touch screen: back leaves the options
// page, else takes back a move (nothing to take back is the frame's Back),
// forward a new game once this one is over; on a keyboard 1-7 drop a disc.
export function onEvent(app, context) {
  const event = context.event
  if (event === 'back') {
    if (frameos.recall('page') === 'options') frameos.remember('page', null)
    else if (!undo(app)) return false
  } else if (event === 'forward') {
    if (frameos.recall('page') === 'options') return false
    const game = loadGame(app)
    if (!replay(game.moves, game.first).winner) return false
    restart(app)
  } else if (event === 'keyDown') {
    const p = context.payload || {}
    if (p.ctrl || p.alt || p.meta) return false
    const key = String(p.key || '').toLowerCase()
    if (key >= '1' && key <= '7') drop(app, Number(key) - 1)
    else if (key === 'backspace' || key === 'u') undo(app)
    else if (key === 'n') restart(app)
    else return false
  } else return false
  return true
}

// One slot of the board, drawn from its look: a ring on the winning four, a
// dot on the last disc.
const Slot = memo(({ cell, t }) => {
  const look = slots[cell].value
  const cx = Math.floor(cell / ROWS) * 100 + 50
  const cy = (ROWS - 1 - (cell % ROWS)) * 100 + 50
  if (!look) return <g><circle cx={cx} cy={cy} r={38} fill={t.hole} stroke={t.holeEdge} strokeWidth={4} /></g>
  const who = Number(look[0])
  return (
    <g>
      <circle cx={cx} cy={cy} r={38} fill={t.discs[who]} stroke={t.discEdge[who]} strokeWidth={5} />
      {look[1] === 'r' ? <circle cx={cx} cy={cy} r={17} fill="none" stroke={t.mark[who]} strokeWidth={9} /> : null}
      {look[1] === 'd' ? <circle cx={cx} cy={cy} r={9} fill={t.mark[who]} /> : null}
    </g>
  )
})

// The board as one drawing, 100 units a cell.
const Board = ({ t, width, height }) => {
  const discs = []
  for (let cell = 0; cell < COLS * ROWS; cell++) discs.push(<Slot cell={cell} t={t} />)
  return (
    <svg viewBox={`-8 -8 ${COLS * 100 + 16} ${ROWS * 100 + 16}`} width={width} height={height}>
      <rect x={-6} y={-6} width={COLS * 100 + 12} height={ROWS * 100 + 12} rx={22} fill={t.board} stroke={t.boardEdge} strokeWidth={4} />
      {discs}
    </svg>
  )
}

// Each column is an element of its own over the drawing: a tap anywhere in
// it drops a disc there, and a frame's keys walk the columns (the ring around
// the one they are on is the cursor) and OK drops one.
const Columns = ({ t, app, width, height }) => {
  const sx = width / (COLS * 100 + 16)
  const edge = (c: number) => (c === 0 ? 0 : c === COLS ? width : Math.round((8 + c * 100) * sx))
  // A theme with a `column` color draws the column's frame itself, else the ring does.
  const lit = t.column ? `focus:border-[${Math.max(4, Math.round(100 * sx * 0.07))}px] focus:border-[${t.column}]` : ''
  const columns = []
  for (let c = 0; c < COLS; c++) {
    columns.push(
      <div className={`absolute left-[${edge(c)}px] top-0 w-[${edge(c + 1) - edge(c)}px] h-[${height}px] rounded-[${Math.round(30 * sx)}px] ${lit}`}
        onClick={() => { drop(app, c); refresh(app) }} />,
    )
  }
  return columns
}

const Swatch = ({ t, who, size }) => (
  <svg viewBox="0 0 40 40" className={`w-[${size}px] h-[${size}px]`}>
    <circle cx={20} cy={20} r={16} fill={t.discs[who]} stroke={t.discEdge[who] === t.discs[who] ? t.holeEdge : t.discEdge[who]} strokeWidth={3} />
  </svg>
)

// The lines and the button a move changes, each reading its signals.
// Whose turn it is, on one line: smaller where `width` would not hold it at
// the size of the lines elsewhere (a watch), never under 13 px.
const StatusLine = memo(({ ui, t, width, size }) => {
  const want = size || ui.big
  const fit = width ? Math.floor(width / (wordsW(status.value, 1) + 1.2 + ui.gap / want)) : want
  const px = Math.max(13, Math.min(want, fit))
  return (
    <div className={`flex items-center gap-[${ui.gap}px] ${width ? 'whitespace-nowrap' : ''}`}>
      {statusWho.value ? <Swatch t={t} who={statusWho.value} size={Math.round(px * 1.2)} /> : null}
      <span className={`text-[${px}px] font-bold leading-tight`}>{status.value}</span>
    </div>
  )
})
const ScoreLine = memo(({ ui, t, nowrap, size }) => <span className={`text-[${size || ui.small}px] ${t.muted} ${nowrap ? 'whitespace-nowrap' : ''}`}>{scoreText.value}</span>)
const NewButton = memo(({ ui, t, app, grow, word }) => (
  <Button ui={ui} grow={grow} className={over.value ? t.primary : t.button} onClick={() => { restart(app); refresh(app) }}>{word || 'New game'}</Button>
))

// On a round panel: whose turn it is over the score, centred in the arc above the board.
const RoundStatus = memo(({ size, small, t }) => (
  <div className="flex flex-col items-center gap-1">
    <div className="flex items-center gap-2">
      {statusWho.value ? <Swatch t={t} who={statusWho.value} size={Math.round(size * 1.2)} /> : null}
      <span className={`text-[${size}px] font-bold leading-tight`}>{status.value}</span>
    </div>
    <span className={`text-[${small}px] ${t.muted}`}>{scoreText.value}</span>
  </div>
))
// "New game", or "New" where the arc between the rim's keys is too narrow for both words.
const RoundNew = memo(({ w, h, size, t, app }) => {
  const words = fitWidth('New game', size) <= w ? 'New game' : 'New'
  return (
    <div className={`w-[${w}px] h-[${h}px] rounded-xl flex items-center justify-center whitespace-nowrap text-[${size}px] font-semibold ${over.value ? t.primary : t.button}`}
      onClick={() => { restart(app); refresh(app) }}>
      {words}
    </div>
  )
})
const UNDO = 'M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z'

// The sizes only change with the canvas: the same object while it does not,
// so the memo()'d parts are not run again for a new one.
let lastUi = null
const stableUi = (ui) => (lastUi && lastUi.W === ui.W && lastUi.H === ui.H ? lastUi : (lastUi = ui))

export function get(app, context) {
  const ui = stableUi(canvasOf(app, context))
  const t = themeOf(app)
  const { vsComputer } = settingsOf(app)

  if (frameos.recall('page') === 'options') {
    const rows = OPTIONS.filter((row) => vsComputer || row.field !== 'level').map((row) => ({
      ...row,
      value: app.state[row.field] || row.options[0][0],
      options: row.field === 'starts' && !vsComputer ? [['you', t.names[1]], ['computer', t.names[2]], ['alternate', 'Take turns']] : row.options,
    }))
    return (
      <OptionsPage ui={ui} t={t} title="Connect four" rows={rows}
        onClose={() => frameos.remember('page', null)} onNew={() => restart(app)} />
    )
  }

  // The computer moves first when it opens, or after the settings changed.
  let game = loadGame(app)
  const settled = settle(app, game)
  if (settled !== game) {
    game = settled
    save(game)
  }
  show(app, game)

  // Round: the board in the square inside the circle, the status in the arc
  // above it, New game in the arc below between Undo and the options on the rim.
  if (ui.round) {
    const { side, chord, rimSpot } = roundRoom(ui.W, ui.H)
    const cell = Math.floor(side / (COLS + 0.16))
    const boardW = Math.round(cell * (COLS + 0.16))
    const boardH = Math.round(cell * (ROWS + 0.16))
    const top = (ui.H - boardH) >> 1
    const size = Math.max(16, Math.min(ui.big, Math.round(top * 0.24)))
    const d = Math.max(40, Math.round(ui.button * 0.86))
    const [ux, uy] = rimSpot(d, boardH, true)
    const [ox, oy] = rimSpot(d, boardH, false)
    const bTop = top + boardH + 8
    const bh = Math.max(40, Math.min(ui.button, uy + d - bTop))
    const newW = Math.min(ox - ux - d - 16, chord(bTop + bh - ui.H / 2))
    return (
      <div className={`relative w-[${ui.W}px] h-[${ui.H}px] ${t.page}`}>
        <div className={`absolute left-0 top-0 w-[${ui.W}px] h-[${top - 6}px] flex items-end justify-center`}>
          <RoundStatus size={size} small={Math.max(14, Math.min(ui.small, size - 4))} t={t} />
        </div>
        <div className={`absolute left-[${(ui.W - boardW) >> 1}px] top-[${top}px] w-[${boardW}px] h-[${boardH}px]`}>
          <Board t={t} width={boardW} height={boardH} />
          <Columns t={t} app={app} width={boardW} height={boardH} />
        </div>
        <div className={`absolute left-[${(ui.W - newW) >> 1}px] top-[${bTop}px]`}>
          <RoundNew w={newW} h={bh} size={Math.min(ui.text, Math.round(bh * 0.4))} t={t} app={app} />
        </div>
        <RimButton x={ux} y={uy} d={d} className={t.button} onClick={() => { undo(app); refresh(app) }}>
          <svg viewBox="0 0 24 24" className={`w-[${Math.round(d * 0.5)}px] h-[${Math.round(d * 0.5)}px]`}><path d={UNDO} fill="currentColor" /></svg>
        </RimButton>
        <RimButton x={ox} y={oy} d={d} className={t.button} onClick={() => frameos.remember('page', 'options')}>
          <SlidersGlyph px={Math.round(d * 0.5)} />
        </RimButton>
      </div>
    )
  }

  // Side by side or stacked, whichever gives the bigger board.
  const sideW = Math.round(Math.max(ui.W * 0.28, ui.text * 9))
  const sideCell = Math.min((ui.W - sideW - ui.pad * 3) / COLS, (ui.H - ui.pad * 2) / ROWS)
  const barH = ui.button
  const stackCell = Math.min((ui.W - ui.pad * 2) / COLS, (ui.H - ui.pad * 2 - ui.gap * 2 - barH * 2) / ROWS)
  const side = sideCell >= stackCell
  const cell = Math.floor((side ? sideCell : stackCell) * 0.995)
  const boardW = Math.round(cell * (COLS + 0.16))
  const boardH = Math.round(cell * (ROWS + 0.16))

  const board = (
    <div className={`relative w-[${boardW}px] h-[${boardH}px] shrink-0`}>
      <Board t={t} width={boardW} height={boardH} />
      <Columns t={t} app={app} width={boardW} height={boardH} />
    </div>
  )
  const statusLine = <StatusLine ui={ui} t={t} />
  const scoreLine = <ScoreLine ui={ui} t={t} />
  // A drop, undo or new game here sets signals; the options page's New game
  // (restart without show) leaves the page, so it is a whole get().
  const undoAction = () => { undo(app); refresh(app) }
  const optionsAction = () => frameos.remember('page', 'options')
  const buttons = [
    <Button ui={ui} grow={!side} className={t.button} onClick={undoAction}>Undo</Button>,
    <NewButton ui={ui} t={t} app={app} grow={!side} />,
    <Button ui={ui} grow={!side} className={t.button} onClick={optionsAction}>Options</Button>,
  ]
  // A key with a glyph in place of a word, where the words would not fit.
  const key = (glyph, onClick) => (
    <div className={`w-[${ui.button}px] h-[${ui.button}px] shrink-0 rounded-xl flex items-center justify-center ${t.button}`} onClick={onClick}>{glyph}</div>
  )
  const glyph = Math.round(ui.button * 0.5)
  const undoGlyph = <svg viewBox="0 0 24 24" className={`w-[${glyph}px] h-[${glyph}px]`}><path d={UNDO} fill="currentColor" /></svg>

  if (side) {
    // The column beside the board. Where it is short (a 320x240 panel), the
    // name on one line and New game over Undo and Options side by side.
    const colW = ui.W - ui.pad * 3 - boardW
    const named = titleSize(ui, colW, 'Connect four')
    const full = textH('Connect four', `text-[${named}px] font-bold leading-tight`, named, colW) + ui.small * 1.5 + ui.big * 1.25 + ui.button * 3 + ui.gap * 7
    const tight = full > ui.H - ui.pad * 2
    const halfW = Math.floor((colW - ui.gap) / 2)
    const halfText = fitText('Options', halfW, ui.text)
    const half = withText(ui, halfText)
    return (
      <div className={`flex w-full h-full p-[${ui.pad}px] gap-[${ui.pad}px] items-center ${t.page}`}>
        {board}
        <div className={`flex-1 h-full flex flex-col gap-[${ui.gap}px]`}>
          <Title ui={ui} width={colW} line={tight}>Connect four</Title>
          {scoreLine}
          <div className="flex-1" />
          {statusLine}
          <div className="flex-1" />
          {tight ? (
            <div className={`space-y-[${ui.gap}px]`}>
              <NewButton ui={ui} t={t} app={app} grow={false} />
              {halfText >= 13 ? (
                <div className={`flex gap-[${ui.gap}px]`}>
                  <Button ui={half} grow className={t.button} onClick={undoAction}>Undo</Button>
                  <Button ui={half} grow className={t.button} onClick={optionsAction}>Options</Button>
                </div>
              ) : (
                <div className={`flex justify-between`}>
                  {key(undoGlyph, undoAction)}
                  {key(<SlidersGlyph px={glyph} />, optionsAction)}
                </div>
              )}
            </div>
          ) : (
            <div className={`space-y-[${ui.gap}px]`}>{buttons}</div>
          )}
        </div>
      </div>
    )
  }
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the rows over and under the
  // board pad their ends, and New game says New where that leaves it too
  // little room (a watch).
  const r = context.cornerRadius || 0
  const rowW = ui.W - 2 * Math.max(ui.pad, Math.ceil(r * 0.6))
  const row = r ? `w-[${rowW}px]` : 'w-full'
  // The row under the board: the three words where each fits a third of it,
  // else (a watch) Undo and Options as keys with their glyphs beside New game.
  const keys = (rowW - ui.gap * 2) / 3 < fitWidth('New game', ui.text)
  const keyNew = r && fitWidth('New game', ui.text) > rowW - 2 * ui.button - 2 * ui.gap ? 'New' : null
  const longest = vsComputer ? 'The computer wins' : `${t.names[1].length > t.names[2].length ? t.names[1] : t.names[2]} to play`
  // Tall (a portrait panel), where the board takes the width and leaves
  // height: the name and the score larger at the top, whose turn it is
  // under the board, and taller buttons.
  if (ui.H > ui.W * 1.25) {
    const statusSize = ui.title
    // What the board leaves of the height goes, some of it, to the buttons and the name.
    const spare = ui.H - ui.pad * 2 - ui.gap * 4 - ui.title * 1.25 - ui.text * 1.3 - boardH - statusSize * 1.6 - ui.button
    const grow = Math.round(Math.max(0, Math.min(ui.button * 0.3, spare * 0.3)))
    const named = spare - grow > ui.title * 0.5 ? Math.round(ui.title * 1.3) : ui.title
    const tallUi = { ...ui, button: ui.button + grow }
    const tallButtons = [
      <Button ui={tallUi} grow className={t.button} onClick={undoAction}>Undo</Button>,
      <NewButton ui={tallUi} t={t} app={app} grow={true} />,
      <Button ui={tallUi} grow className={t.button} onClick={optionsAction}>Options</Button>,
    ]
    return (
      <div className={`flex flex-col w-full h-full p-[${ui.pad}px] gap-[${ui.gap}px] items-center ${t.page}`}>
        <div className={`${row} flex flex-col`}>
          <span className={`text-[${named}px] font-bold leading-tight`}>Connect four</span>
          <ScoreLine ui={ui} t={t} size={ui.text} />
        </div>
        <div className="flex-1" />
        {board}
        <div className={`h-[${Math.round(statusSize * 1.6)}px] flex items-center justify-center`}>
          <StatusLine ui={ui} t={t} width={rowW} size={statusSize} />
        </div>
        <div className="flex-1" />
        {keys ? (
          <div className={`flex ${row} gap-[${ui.gap}px]`}>
            {key(undoGlyph, undoAction)}
            <NewButton ui={ui} t={t} app={app} grow={true} word={keyNew} />
            {key(<SlidersGlyph px={glyph} />, optionsAction)}
          </div>
        ) : (
          <div className={`flex ${row} gap-[${ui.gap}px]`}>{tallButtons}</div>
        )}
      </div>
    )
  }
  // Whose turn it is beside the score where both fit the row, else one over
  // the other (a watch).
  const beside = wordsW(longest, ui.big) + ui.big * 1.2 + ui.gap * 2 + wordsW(scoreText.peek(), ui.small) <= rowW
  return (
    <div className={`flex flex-col w-full h-full p-[${ui.pad}px] gap-[${ui.gap}px] items-center ${t.page}`}>
      {beside ? (
        <div className={`flex items-center justify-between ${row} h-[${barH}px]`}>
          {statusLine}
          {scoreLine}
        </div>
      ) : (
        <div className={`flex flex-col justify-center ${row} h-[${barH}px]`}>
          <StatusLine ui={ui} t={t} width={rowW} />
          <ScoreLine ui={ui} t={t} nowrap />
        </div>
      )}
      <div className="flex-1 flex items-center justify-center">{board}</div>
      {keys ? (
        <div className={`flex ${row} gap-[${ui.gap}px]`}>
          {key(undoGlyph, undoAction)}
          <NewButton ui={ui} t={t} app={app} grow={true} word={keyNew} />
          {key(<SlidersGlyph px={glyph} />, optionsAction)}
        </div>
      ) : (
        <div className={`flex ${row} gap-[${ui.gap}px]`}>{buttons}</div>
      )}
    </div>
  )
}
