// @name Word guess
// @background #f3f0e8
// @refresh 3600
// Guess the five-letter word in six tries. Each guess marks its letters: in
// the right spot, in the word but elsewhere, or not in it, and the keyboard
// keeps the score. A daily word (the same for everyone that day) or endless
// words, with stats kept on the frame. Type on the keys on the screen, or on
// a keyboard on a Pi.
import { ANSWERS, MORE_WORDS } from './words'
import { score, letterStates, dayNumber, dailyIndex } from './logic'
import { highContrast, inkPaper, canvasOf, Button, OptionsPage, roundOf, RoundKey, RoundButton } from './ui'

const THEMES = {
  color: {
    page: 'bg-[#f3f0e8] text-[#1f2a30]',
    muted: 'text-[#5f6a70]',
    button: 'bg-[#e1dccf] text-[#1f2a30] active:bg-[#d2cbba]',
    primary: 'bg-[#3e6b4f] text-white active:bg-[#4d8262]',
    on: 'bg-[#3e6b4f] text-white',
    off: 'bg-[#e1dccf] text-[#1f2a30]',
    empty: 'border-2 border-[#d4cdbd]',
    typing: 'border-2 border-[#6b7378]',
    c: 'bg-[#3e6b4f] text-white',
    p: 'bg-[#c99a2e] text-white',
    a: 'bg-[#7d858a] text-white',
    key: 'bg-[#e1dccf] text-[#1f2a30] active:bg-[#d2cbba]',
    bar: 'bg-[#7d858a] text-white',
    barNow: 'bg-[#3e6b4f] text-white',
  },
  high: {
    page: 'bg-white text-black',
    muted: 'text-black',
    button: 'bg-white text-black border-2 border-black',
    primary: 'bg-black text-white',
    on: 'bg-black text-white',
    off: 'bg-white text-black border-2 border-black',
    empty: 'border border-black',
    typing: 'border-2 border-black',
    // Never by color alone: filled is the right spot, a double frame is in
    // the word elsewhere, a bare letter is not in it.
    c: 'bg-black text-white',
    p: 'double',
    a: 'bg-white text-black',
    key: 'bg-white text-black border-2 border-black',
    bar: 'bg-white text-black border-2 border-black',
    barNow: 'bg-black text-white',
  },
  // Color e-paper: the color theme in the panel's own inks, outlines in black.
  ink: {
    page: 'bg-white text-black',
    muted: 'text-black',
    button: 'bg-white text-black border-2 border-black',
    primary: 'bg-[#006b2e] text-white',
    on: 'bg-[#006b2e] text-white',
    off: 'bg-white text-black border-2 border-black',
    empty: 'border-2 border-black',
    typing: 'border-[3px] border-black',
    c: 'bg-[#006b2e] text-white',
    p: 'bg-[#ffff00] text-black',
    a: 'bg-black text-white',
    key: 'bg-white text-black border-2 border-black',
    bar: 'bg-black text-white',
    barNow: 'bg-[#006b2e] text-white',
  },
}

const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm']
const PRAISE = ['Genius!', 'Magnificent!', 'Impressive!', 'Splendid!', 'Great!', 'Phew!']

const answerList = () => ANSWERS.split(' ')
const isWord = (word: string) => (' ' + ANSWERS + ' ').indexOf(` ${word} `) >= 0 || MORE_WORDS.indexOf(` ${word} `) >= 0
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

const truthy = (v) => v === true || v === 'true' || v === 1 || v === '1'
const settingsOf = (app) => ({
  daily: app.state.mode !== 'endless',
  anyWord: app.state.acceptAnyWord === undefined || app.state.acceptAnyWord === null || app.state.acceptAnyWord === '' ? true : truthy(app.state.acceptAnyWord),
})

// The game in progress, kept in the scene's private `game` field: the mode,
// the day (daily) or a counter (endless), which answer, the guesses.
type Game = { mode: string; day: number; round: number; answer: number; guesses: string[]; done: boolean; won: boolean }
const loadGame = (app): Game | null => {
  const g = app.state.game
  return g && Array.isArray(g.guesses) && typeof g.answer === 'number' ? g : null
}
const save = (game: Game) => frameos.setState('game', game)

type ModeStats = { played: number; wins: number; streak: number; best: number; dist: number[]; lastDay: number }
const emptyStats = (): ModeStats => ({ played: 0, wins: 0, streak: 0, best: 0, dist: [0, 0, 0, 0, 0, 0], lastDay: -1 })
const loadStats = (app, mode: string): ModeStats => {
  const all = app.state.stats && typeof app.state.stats === 'object' ? app.state.stats : {}
  const s = all[mode]
  return s && Array.isArray(s.dist) ? s : emptyStats()
}
const saveStats = (app, mode: string, stats: ModeStats) => {
  const all = app.state.stats && typeof app.state.stats === 'object' ? { ...app.state.stats } : {}
  all[mode] = stats
  frameos.setState('stats', all)
}

const newGame = (app, daily: boolean, previous: Game | null): Game => {
  const count = answerList().length
  const today = dayNumber(new Date())
  frameos.remember('draft', '')
  frameos.remember('message', '')
  if (daily) return { mode: 'daily', day: today, round: 0, answer: dailyIndex(today, count), guesses: [], done: false, won: false }
  // An endless word: random, but never the one just played.
  let answer = Math.floor(Math.random() * count)
  if (previous && previous.answer === answer) answer = (answer + 1) % count
  return { mode: 'endless', day: today, round: (previous?.round || 0) + 1, answer, guesses: [], done: false, won: false }
}

const draftOf = () => String(frameos.recall('draft') || '')
const say = (message: string) => frameos.remember('message', message)

// What a key changes is signals: each square of the grid, each key's mark and
// the line under the title. A key runs only the components that read them,
// not get().
const squares = Array.from({ length: 30 }, () => signal('empty '))
const keyMarks = {}
for (const k of ROWS.join('')) keyMarks[k] = signal('key')
const note = signal('')
// The game get() last loaded (a key plays on it), the app it ran with and the
// line shown when there is no message.
let game: Game | null = null
let lastApp = null
let subtitle = ''

// The signals from the game, the word being typed and the message. A signal
// set to what it holds already wakes nothing.
const sync = () => {
  const answer = answerList()[game.answer]
  const draft = draftOf()
  for (let r = 0; r < 6; r++) {
    const guess = game.guesses[r]
    const marks = guess ? score(guess, answer) : ''
    const typing = !guess && r === game.guesses.length && !game.done
    for (let i = 0; i < 5; i++) {
      const letter = guess ? guess[i] : typing ? draft[i] || '' : ''
      const mark = guess ? marks[i] : typing && letter ? 'typing' : 'empty'
      const square = `${mark} ${letter}`
      if (squares[r * 5 + i].peek() !== square) squares[r * 5 + i].value = square
    }
  }
  const states = letterStates(game.guesses, answer)
  for (const k in keyMarks) {
    if (keyMarks[k].peek() !== (states[k] || 'key')) keyMarks[k].value = states[k] || 'key'
  }
  const line = String(frameos.recall('message') || '') || subtitle
  if (note.peek() !== line) note.value = line
}

// A letter, a backspace or Enter, from the keys on the screen or a keyboard.
// A guess that ends the game changes no signal: the result takes the
// keyboard's place, and get() draws it.
const press = (key: string) => {
  if (!game || game.done) return
  let draft = draftOf()
  say('')
  if (key === 'enter') submit(lastApp, game, draft)
  else {
    if (key === 'back') draft = draft.slice(0, -1)
    else if (/^[a-z]$/.test(key) && draft.length < 5) draft += key
    frameos.remember('draft', draft)
  }
  if (!game.done) sync()
}

const submit = (app, current: Game, guess: string) => {
  if (guess.length < 5) {
    say('Five letters, please')
    return
  }
  const answer = answerList()[current.answer]
  if (!settingsOf(app).anyWord && guess !== answer && !isWord(guess)) {
    say(`"${guess.toUpperCase()}" is not in the word list`)
    return
  }
  const guesses = [...current.guesses, guess]
  const won = guess === answer
  const done = won || guesses.length === 6
  game = { ...current, guesses, done, won }
  save(game)
  frameos.remember('draft', '')
  if (!done) return
  // The stats for this mode. A daily streak needs yesterday's word solved.
  const stats = loadStats(app, current.mode)
  stats.played++
  if (won) {
    stats.wins++
    stats.dist[guesses.length - 1]++
    stats.streak = current.mode === 'daily' && stats.lastDay !== current.day - 1 ? 1 : stats.streak + 1
    stats.best = Math.max(stats.best, stats.streak)
  } else stats.streak = 0
  stats.lastDay = current.day
  saveStats(app, current.mode, stats)
}

// A real keyboard on a Pi: letters, Backspace and Enter. On frames with
// buttons back leaves the options page, and forward is the next endless word
// once one is done.
export function onEvent(app, context) {
  if (frameos.recall('page') === 'options') {
    if (context.event !== 'back') return false
    frameos.remember('page', null)
    return true
  }
  if (context.event === 'forward') {
    const game = loadGame(app)
    if (!game || !game.done || game.mode !== 'endless') return false
    save(newGame(app, false, game))
    return true
  }
  if (context.event !== 'keyDown') return false
  const p = context.payload || {}
  if (p.ctrl || p.alt || p.meta) return false
  const key = String(p.key || '')
  game = loadGame(app)
  lastApp = app
  if (key === 'Enter') press('enter')
  else if (key === 'Backspace') press('back')
  else if (/^[a-zA-Z]$/.test(key)) press(key.toLowerCase())
  else return false
  return true
}

// One square of the grid, or one key: `mark` is "c", "p", "a", or the look of
// an empty or typed square.
const Square = ({ t, mark, className, children, onClick, thin }: any) => {
  const look = mark === 'c' || mark === 'p' || mark === 'a' ? t[mark] : mark === 'typing' ? t.typing : mark === 'key' ? t.key : t.empty
  if (look === 'double') {
    // High contrast's "elsewhere": a frame inside a frame (thinner in a
    // small square, so the letter keeps its room).
    return (
      <div className={`${className} bg-white text-black ${thin ? 'border-2 p-[1px]' : 'border-[3px] p-[3px]'} border-black`} onClick={onClick}>
        <div className={`w-full h-full ${thin ? 'border' : 'border-2'} border-black rounded-[3px] flex items-center justify-center`}>{children}</div>
      </div>
    )
  }
  return (
    <div className={`${className} flex items-center justify-center ${look}`} onClick={onClick}>
      {children}
    </div>
  )
}

// Square `i` of the grid, row by row.
const Cell = memo(({ t, i, className, thin }) => {
  const square = squares[i].value
  const space = square.indexOf(' ')
  return (
    <Square t={t} mark={square.slice(0, space)} className={className} thin={thin}>
      {square.slice(space + 1)}
    </Square>
  )
})

const Grid = ({ t, tile, gap }) => {
  const rows = []
  for (let r = 0; r < 6; r++) {
    const cells = []
    for (let i = 0; i < 5; i++) {
      cells.push(<Cell t={t} i={r * 5 + i} thin={tile < 34} className={`w-[${tile}px] h-[${tile}px] rounded-[${Math.max(2, Math.min(6, Math.round(tile * 0.12)))}px] text-[${Math.round(tile * 0.55)}px] font-bold uppercase`} />)
    }
    rows.push(<div className={`flex gap-[${gap}px]`}>{cells}</div>)
  }
  return <div className={`flex flex-col gap-[${gap}px]`}>{rows}</div>
}

// One key: a letter shows the best it has done so far.
const Key = memo(({ t, k, label, className, thin }) => (
  <Square t={t} mark={keyMarks[k] ? keyMarks[k].value : 'key'} onClick={() => press(k)} className={className} thin={thin}>
    {label}
  </Square>
))

// The keys, `width` across: ten keys a row, the middle row set in by half a
// key, Del and Enter a key and a half wide.
const Keyboard = ({ t, width, keyH, text, gap }) => {
  const keyW = Math.floor((width - gap * 9) / 10)
  const wideW = Math.floor(keyW * 1.5 + gap / 2)
  // Enter and Del: no larger than fits their key with a margin either side.
  const word = (label: string, w: number) => Math.max(9, Math.min(Math.round(text * 0.8), Math.floor((w - 8) / (label.length * 0.62))))
  const corner = Math.max(3, Math.min(8, Math.round(Math.min(keyW, keyH) * 0.2)))
  const key = (k: string, label: string, w: number) => (
    <Key t={t} k={k} label={label} thin={keyW < 34}
      className={`w-[${w}px] h-[${keyH}px] rounded-[${corner}px] whitespace-nowrap font-bold ${label.length === 1 ? `uppercase text-[${text}px]` : `text-[${word(label, w)}px]`}`} />
  )
  return (
    <div className={`flex flex-col items-center gap-[${gap}px] w-[${width}px]`}>
      <div className={`flex gap-[${gap}px]`}>{ROWS[0].split('').map((k) => key(k, k, keyW))}</div>
      <div className={`flex gap-[${gap}px]`}>{ROWS[1].split('').map((k) => key(k, k, keyW))}</div>
      <div className={`flex gap-[${gap}px]`}>
        {key('back', 'Del', wideW)}
        {ROWS[2].split('').map((k) => key(k, k, keyW))}
        {key('enter', 'Enter', wideW)}
      </div>
    </div>
  )
}

// The message, else which word this is.
const Note = memo(({ ui, t }) => <span className={`text-[${ui.small}px] ${t.muted} truncate`}>{note.value}</span>)

// The end of a game: how it went, the stats for the mode, what next.
const Result = ({ app, ui, t, game, stats, compact }) => {
  const answer = answerList()[game.answer]
  const headline = game.won ? PRAISE[game.guesses.length - 1] : answer.toUpperCase()
  const sub = game.won ? `${game.guesses.length} of 6` : 'was the word'
  const winRate = stats.played ? Math.round((stats.wins * 100) / stats.played) : 0
  const most = Math.max(1, ...stats.dist)
  const number = (value, label) => (
    <div className="flex-1 flex flex-col items-center">
      <span className={`text-[${ui.big}px] font-bold leading-tight`}>{String(value)}</span>
      <span className={`text-[${Math.round(ui.small * 0.85)}px] ${t.muted}`}>{label}</span>
    </div>
  )
  const next = game.mode === 'endless'
    ? <Button ui={ui} grow className={t.primary} onClick={() => save(newGame(app, false, game))}>Next word</Button>
    : <Button ui={ui} grow className={t.button} onClick={() => frameos.setState('mode', 'endless')}>Practice</Button>
  return (
    <div className={`flex flex-col w-full gap-[${ui.gap}px]`}>
      <div className={`flex items-end gap-[${ui.gap}px]`}>
        <span className={`text-[${ui.title}px] font-bold leading-tight`}>{headline}</span>
        <span className={`text-[${ui.text}px] ${t.muted} pb-[4px]`}>{sub}</span>
      </div>
      <div className="flex">
        {number(stats.played, 'played')}
        {number(winRate, 'win %')}
        {number(stats.streak, 'streak')}
        {number(stats.best, 'best streak')}
      </div>
      {compact ? null : (
        <div className="flex flex-col gap-[4px]">
          {stats.dist.map((n, i) => (
            <div className={`flex items-center gap-[8px] text-[${ui.small}px]`}>
              <span className="w-[16px] font-bold">{String(i + 1)}</span>
              <div className="flex-1">
                <div className={`w-[${Math.max(8, Math.round((n * 100) / most))}%] min-w-[30px] h-[${Math.round(ui.small * 1.35)}px] rounded flex items-center justify-end px-[6px] font-bold ${game.won && game.guesses.length === i + 1 ? t.barNow : t.bar}`}>
                  {String(n)}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      <div className={`flex items-center gap-[${ui.gap}px]`}>
        {game.mode === 'daily' ? <span className={`flex-1 text-[${ui.small}px] ${t.muted}`}>A new word at midnight</span> : null}
        {next}
      </div>
    </div>
  )
}

// Round: the keys narrow row by row as the circle does (ten, nine, seven
// letters, then Del and Enter), as low as the circle lets them go; the grid
// above them as big as the room left allows, the note in the arc on top and
// Options beside the grid. A finished game shows its result in the keys'
// place.
const RoundKeyboard = ({ t, keyW, keyH, gap }) => {
  const key = (k: string, label: string, w: number) => (
    <Key t={t} k={k} label={label} thin={keyW < 34}
      className={`w-[${w}px] h-[${keyH}px] rounded-lg whitespace-nowrap font-bold ${label.length === 1 ? `uppercase text-[${Math.round(keyH * 0.45)}px]` : `text-[${Math.round(keyH * 0.42)}px]`}`} />
  )
  const wide = keyW * 2 + gap
  return (
    <div className={`flex flex-col items-center gap-[${gap}px]`}>
      {ROWS.map((row) => <div className={`flex gap-[${gap}px]`}>{row.split('').map((k) => key(k, k, keyW))}</div>)}
      <div className={`flex gap-[${gap * 3}px]`}>
        {key('back', 'Del', wide)}
        {key('enter', 'Enter', wide)}
      </div>
    </div>
  )
}

const roundPage = (app, ui, t, room, game: Game, stats: ModeStats) => {
  const cx = room.W / 2
  const cy = room.H / 2
  const gap = 4
  const keyW = Math.floor(room.r * 0.148)
  const keyH = Math.round(keyW * 1.08)
  // Each row's bottom as low as its width fits the circle, and above the next.
  const widths = [10, 9, 7].map((n) => keyW * n + gap * (n - 1)).concat([keyW * 4 + gap * 5])
  let bottom = Math.round(cy + room.r - 10)
  for (let i = widths.length - 1; i >= 0; i--) {
    const fits = Math.floor(cy + Math.sqrt(room.r * room.r - (widths[i] / 2) * (widths[i] / 2)))
    bottom = Math.min(bottom, fits) - keyH - gap
  }
  const keysTop = bottom + gap
  const noteTop = Math.round(cy - room.r + ui.small * 1.6)
  const gridTop = noteTop + Math.round(ui.small * 1.5)
  const tile = Math.floor((keysTop - ui.gap - gridTop - gap * 5) / 6)
  const gridW = tile * 5 + gap * 4
  const key = Math.min(52, Math.round(room.r * 0.24))
  return (
    <div className={`relative w-[${room.W}px] h-[${room.H}px] ${t.page}`}>
      <div className={`absolute left-0 top-[${noteTop}px] w-[${room.W}px] flex justify-center`}>
        <Note ui={ui} t={t} />
      </div>
      <div className={`absolute left-[${Math.round(cx - gridW / 2)}px] top-[${gridTop}px]`}>
        <Grid t={t} tile={tile} gap={gap} />
      </div>
      <div className={`absolute left-[${Math.round(cx + gridW / 2 + (room.r - gridW / 2) * 0.28)}px] top-[${Math.round(gridTop + (tile * 6 + gap * 5) / 2 - key / 2)}px]`}>
        <RoundKey size={key} t={t} icon="more" onClick={() => frameos.remember('page', 'options')} />
      </div>
      <div className={`absolute left-0 top-[${keysTop}px] w-[${room.W}px] flex justify-center`}>
        {game.done
          ? <RoundResult app={app} ui={ui} t={t} room={room} game={game} stats={stats} />
          : <RoundKeyboard t={t} keyW={keyW} keyH={keyH} gap={gap} />}
      </div>
    </div>
  )
}

// Round: the result, centred: how it went, the stats in a row, what next.
const RoundResult = ({ app, ui, t, room, game, stats }) => {
  const answer = answerList()[game.answer]
  const headline = game.won ? PRAISE[game.guesses.length - 1] : answer.toUpperCase()
  const sub = game.won ? `${game.guesses.length} of 6` : 'was the word'
  const winRate = stats.played ? Math.round((stats.wins * 100) / stats.played) : 0
  const number = (value, label) => (
    <div className="flex flex-col items-center">
      <span className={`text-[${ui.big}px] font-bold leading-tight`}>{String(value)}</span>
      <span className={`text-[${ui.small}px] ${t.muted}`}>{label}</span>
    </div>
  )
  return (
    <div className={`flex flex-col items-center gap-[${Math.round(ui.gap * 0.6)}px]`}>
      <div className={`flex items-end gap-[${ui.gap}px]`}>
        <span className={`text-[${ui.big}px] font-bold leading-tight`}>{headline}</span>
        <span className={`text-[${ui.small}px] ${t.muted}`}>{sub}</span>
      </div>
      <div className={`flex gap-[${ui.gap * 2}px]`}>
        {number(stats.played, 'played')}
        {number(winRate, 'win %')}
        {number(stats.streak, 'streak')}
      </div>
      {game.mode === 'endless'
        ? <RoundButton room={room} ui={ui} className={t.primary} onClick={() => save(newGame(app, false, game))}>Next word</RoundButton>
        : <RoundButton room={room} ui={ui} className={t.button} onClick={() => frameos.setState('mode', 'endless')}>Practice</RoundButton>}
    </div>
  )
}

// The sizes kept as one object while they stay the same: what the memo()'d
// components are given stays equal.
let steady = null
const steadyUi = (ui) => (steady && Object.keys(ui).every((key) => ui[key] === steady[key]) ? steady : (steady = ui))

export function get(app, context) {
  lastApp = app
  const ui = steadyUi(canvasOf(app, context))
  const t = highContrast(app) ? THEMES.high : inkPaper(app) ? THEMES.ink : THEMES.color
  const settings = settingsOf(app)
  const room = roundOf(context)

  if (frameos.recall('page') === 'options') {
    const rows = [
      { field: 'mode', label: 'Word', value: settings.daily ? 'daily' : 'endless', options: [['daily', 'Daily'], ['endless', 'Endless']] },
      { field: 'acceptAnyWord', label: 'Guesses', value: settings.anyWord ? 'true' : 'false', options: [['true', 'Any five letters'], ['false', 'Listed words']] },
    ]
    return <OptionsPage ui={ui} t={t} title="Word guess" rows={rows} room={room}
      onClose={() => frameos.remember('page', null)}
      onNew={() => {
        save(newGame(app, settingsOf(app).daily, loadGame(app)))
        frameos.remember('page', null)
      }} />
  }

  // Today's word, a new day's, or an endless one when the mode changed.
  const today = dayNumber(new Date())
  game = loadGame(app)
  if (!game || (settings.daily ? game.mode !== 'daily' || game.day !== today : game.mode !== 'endless')) {
    game = newGame(app, settings.daily, game)
    save(game)
  }
  const stats = loadStats(app, game.mode)
  const gap = Math.max(4, Math.round(ui.gap * 0.6))
  // Beside the grid while that leaves the keys at least 26 px wide; on a
  // short, wide panel where it would not (the 4.2" and 2.8" panels) the grid
  // and the header share the top and the keys get the whole width below.
  const sideTile = Math.floor(Math.min((ui.H - ui.pad * 2 - gap * 5) / 6, (ui.W * 0.42 - gap * 4) / 5))
  const sideW = ui.W - ui.pad * 3 - sideTile * 5 - gap * 4
  const sideKeyW = (sideW - gap * 9) / 10
  const wideOnly = ui.W >= ui.H * 1.15
  const side = wideOnly && (sideKeyW >= 26 || game.done)
  const wide = wideOnly && !side
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"), stacked: the header pads its
  // ends, and the keyboard (or the result), whose bottom corners are keys,
  // sits in from both edges; where the header's ends leave it too little
  // room (a watch) it sits in from both edges too.
  const r = wideOnly ? 0 : context.cornerRadius || 0
  const ends = Math.max(ui.pad, Math.ceil(r * 0.6))
  const inset = Math.max(ui.pad, Math.ceil(r * 0.35))
  const cramped = r > 0 && ui.W - 2 * ends < 300
  const headW = ui.W - 2 * (cramped ? inset : ends)
  // The stacked and wide layouts' sizes.
  const kbW = ui.W - inset * 2
  const keyW = (kbW - gap * 9) / 10
  const keyH = wide
    ? Math.round(Math.min(keyW * 1.1, ui.H * 0.12))
    : Math.round(Math.min(Math.max(40, Math.min(ui.H * 0.085, ui.W / 9)), keyW * 1.5))
  const keysH = keyH * 3 + gap * 2
  const wideTile = Math.floor(Math.min((ui.H - ui.pad * 2 - keysH - ui.gap - gap * 5) / 6, (ui.W * 0.42 - gap * 4) / 5))
  const wideColW = kbW - wideTile * 5 - gap * 4 - ui.pad
  const wideTitle = Math.max(16, Math.min(ui.big, Math.floor(wideColW / 6)))
  // The month in full where the line has room for it.
  const optionsW = Math.round(ui.text * 4.9)
  const noteRoom = wide ? wideColW : (side ? sideW : headW) - optionsW - ui.gap
  const when = new Date()
  const month = MONTHS[when.getMonth()]
  const long = `Daily · ${when.getDate()} ${month}`
  subtitle = game.mode === 'daily'
    ? (long.length * ui.small * 0.52 <= noteRoom ? long : `Daily · ${when.getDate()} ${month.slice(0, 3)}`)
    : `Endless · word ${game.round}`
  sync()

  if (room) return roundPage(app, ui, t, room, game, stats)
  const openOptions = () => frameos.remember('page', 'options')
  const header = (
    <div className={`flex items-center gap-[${ui.gap}px] ${r ? `w-[${headW}px]` : 'w-full'}`}>
      <div className="flex-1 min-w-0 flex flex-col">
        <span className={`text-[${ui.big}px] font-bold leading-tight`}>Word guess</span>
        <Note ui={ui} t={t} />
      </div>
      <Button ui={ui} className={t.button} onClick={openOptions}>Options</Button>
    </div>
  )

  if (side) {
    // The grid on the left at full height, the keyboard (or the result) on the right.
    const tile = sideTile
    const rightW = sideW
    // Keys as tall as the room allows, but never more than twice as tall as wide.
    const keyH = Math.round(Math.max(44, Math.min(((ui.H - ui.pad * 2 - ui.button - ui.gap * 2 - gap * 2) / 3) * 0.8, sideKeyW * 2)))
    return (
      <div className={`flex w-full h-full p-[${ui.pad}px] gap-[${ui.pad}px] items-center ${t.page}`}>
        <Grid t={t} tile={tile} gap={gap} />
        <div className={`w-[${rightW}px] h-full flex flex-col gap-[${ui.gap}px]`}>
          {header}
          <div className="flex-1 flex items-center">
            {game.done
              ? <Result app={app} ui={ui} t={t} game={game} stats={stats} compact={ui.H < 420} />
              : <Keyboard t={t} width={rightW} keyH={keyH} text={Math.round(Math.min(keyH * 0.42, rightW / 18))} gap={gap} />}
          </div>
        </div>
      </div>
    )
  }
  if (wide) {
    // The grid with the title, the line and Options beside it, the keys the
    // whole width below.
    return (
      <div className={`flex flex-col w-full h-full p-[${ui.pad}px] gap-[${ui.gap}px] ${t.page}`}>
        <div className={`flex-1 flex items-center gap-[${ui.pad}px]`}>
          <Grid t={t} tile={wideTile} gap={gap} />
          <div className={`w-[${wideColW}px] flex flex-col items-start gap-[${ui.gap}px]`}>
            <div className="w-full flex flex-col">
              <span className={`text-[${wideTitle}px] font-bold leading-tight whitespace-nowrap`}>Word guess</span>
              <Note ui={ui} t={t} />
            </div>
            <Button ui={ui} className={t.button} onClick={openOptions}>Options</Button>
          </div>
        </div>
        <Keyboard t={t} width={kbW} keyH={keyH} text={Math.round(Math.min(keyH * 0.48, keyW * 0.55))} gap={gap} />
      </div>
    )
  }
  // Stacked: the header, the grid, the keyboard (or the result) below. The
  // grid takes what the rest leaves; the result drops its bars when the grid
  // would get too small.
  const resultH = (full: boolean) =>
    ui.title * 1.25 + ui.big * 1.25 + ui.small * 1.2 + ui.button + ui.gap * 3 + (full ? 6 * (Math.round(ui.small * 1.35) + 4) + ui.gap : 0)
  const top = cramped ? inset : ui.pad
  const tileFor = (below: number) =>
    Math.floor(Math.min((ui.H - top - inset - ui.button - below - ui.gap * 3 - gap * 5) / 6, (ui.W - ui.pad * 2 - gap * 4) / 5, ui.W / 7))
  const full = game.done && tileFor(resultH(true)) >= Math.max(36, ui.H * 0.06)
  const tile = tileFor(game.done ? resultH(full) : keysH)
  const result = <Result app={app} ui={ui} t={t} game={game} stats={stats} compact={!full} />
  return (
    <div className={`flex flex-col w-full h-full px-[${ui.pad}px] pt-[${top}px] pb-[${inset}px] gap-[${ui.gap}px] items-center ${t.page}`}>
      {header}
      <div className="flex-1 flex items-center justify-center">
        <Grid t={t} tile={tile} gap={gap} />
      </div>
      {game.done
        ? r ? <div className={`w-[${kbW}px]`}>{result}</div> : result
        : <Keyboard t={t} width={kbW} keyH={keyH} text={Math.round(Math.min(keyH * 0.45, ui.W / 20))} gap={gap} />}
    </div>
  )
}
