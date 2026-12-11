const FILES = 'abcdefgh'
const PIECE_NAMES = { p: 'P', n: 'N', b: 'B', r: 'R', q: 'Q', k: 'K' }
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w'
const SAMPLE_PUZZLE = {
  game: { id: 'sample', fen: '6k1/5ppp/8/8/8/8/5PPP/6K1 w' },
  puzzle: {
    id: 'sample-mate-net',
    rating: 1200,
    solution: ['g2g4'],
    themes: ['quietMove', 'endgame', 'advantage'],
    source: 'sample'
  },
  notice: 'Offline sample position shown while the Lichess daily puzzle is unavailable.'
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

function boolValue(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  return value === true || value === 'true'
}

function hex(value, fallback) {
  const text = String(value || '').trim()
  return /^#[0-9a-fA-F]{6}$/.test(text) ? text : fallback
}

// How the panel shows color: 'color' (a screen: the colors as set), 'ink'
// (color e-paper: solid inks only, a pale or translucent color turns to
// speckle) or 'mono' (no color: black on white, greys turn to dots).
function lookOf(frame) {
  if (frame && frame.color === false) return 'mono'
  if (frame && frame.paper === true) return 'ink'
  return 'color'
}

// A color field: what it is set to, or where it is left at its default, the
// default made for the panel (`paper`: e-paper's own; null keeps the default).
function colorOf(value, fallback, paper) {
  const set = hex(value, fallback)
  return paper && set.toLowerCase() === fallback ? paper : set
}

// The colors of the board, the card and the words, for the panel's look.
function paletteOf(look, config) {
  const flat = look !== 'color'
  const ink = look === 'ink'
  return {
    look: look,
    flat: flat,
    title: String(config.title || 'Chess puzzle of the day'),
    accent: colorOf(config.accentColor, '#c08457', ink ? '#cc0000' : flat ? '#000000' : null),
    lightSquare: colorOf(config.lightSquare, '#f3ead7', flat ? '#ffffff' : null),
    darkSquare: colorOf(config.darkSquare, '#6e7f71', ink ? '#006b2e' : null),
    // No color: the dark squares are hatched, so the pieces on them stay whole.
    hatch: look === 'mono' && hex(config.darkSquare, '#6e7f71').toLowerCase() === '#6e7f71',
    showCoordinates: boolValue(config.showCoordinates, true),
    autoOrient: boolValue(config.autoOrient, true),
    showThemes: boolValue(config.showThemes, true),
    ink: flat ? '#000000' : '#14202b',
    muted: flat ? '#000000' : '#5c665f',
    soft: flat ? '#000000' : '#26323a',
    tags: flat ? '#000000' : '#7b6b54',
    rule: flat ? '#000000' : '#d8cdb9',
    coordinate: flat ? '#000000' : '#19232a'
  }
}

// Diagonal lines across a square, `n` to a side: a dark square without grey.
function hatchPath(x, y, s, n) {
  let d = ''
  for (let i = 1; i < n * 2; i++) {
    const t = (i * s) / n
    d += 'M' + px(x + Math.min(t, s)) + ' ' + px(y + Math.max(0, t - s)) + 'L' + px(x + Math.max(0, t - s)) + ' ' + px(y + Math.min(t, s))
  }
  return d
}

function moveToText(move) {
  if (!move || move.length < 4) return ''
  const promo = move.length > 4 ? '=' + move.charAt(4).toUpperCase() : ''
  // An en dash between the squares: the frame's fonts have no arrow.
  return move.substring(0, 2) + '–' + move.substring(2, 4) + promo
}

function titleCaseTheme(theme) {
  return String(theme || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, function (m) { return m.toUpperCase() })
}

function cloneBoard(board) {
  return board.map(function (row) { return row.slice() })
}

function initialBoard() {
  return [
    'rnbqkbnr'.split(''),
    'pppppppp'.split(''),
    '        '.split(''),
    '        '.split(''),
    '        '.split(''),
    '        '.split(''),
    'PPPPPPPP'.split(''),
    'RNBQKBNR'.split('')
  ]
}

function parseFen(fen) {
  const parts = String(fen || START_FEN).split(/\s+/)
  const rows = (parts[0] || '8/8/8/8/8/8/8/8').split('/')
  const board = []
  for (let r = 0; r < 8; r++) {
    const row = []
    const text = rows[r] || '8'
    for (let i = 0; i < text.length; i++) {
      const ch = text.charAt(i)
      const empty = parseInt(ch, 10)
      if (empty > 0) {
        for (let n = 0; n < empty; n++) row.push('')
      } else {
        row.push(ch)
      }
    }
    while (row.length < 8) row.push('')
    board.push(row.slice(0, 8))
  }
  return { board: board, turn: parts[1] === 'b' ? 'b' : 'w' }
}

function boardToFen(board, turn) {
  const rows = []
  for (let r = 0; r < 8; r++) {
    let row = ''
    let empty = 0
    for (let c = 0; c < 8; c++) {
      const piece = board[r][c]
      if (!piece || piece === ' ') {
        empty++
      } else {
        if (empty) row += String(empty)
        empty = 0
        row += piece
      }
    }
    if (empty) row += String(empty)
    rows.push(row)
  }
  return rows.join('/') + ' ' + turn
}

function tokenizePgn(pgn) {
  let text = String(pgn || '')
  text = text.replace(/\[[^\]]*\]/g, ' ')
  text = text.replace(/\{[^}]*\}/g, ' ')
  while (/\([^()]*\)/.test(text)) text = text.replace(/\([^()]*\)/g, ' ')
  text = text.replace(/;[^\n]*/g, ' ')
  text = text.replace(/\$\d+/g, ' ')
  return text.split(/\s+/).filter(function (token) {
    if (!token) return false
    if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(token)) return false
    if (/^\d+\.(\.\.)?$/.test(token)) return false
    if (/^\d+\.\.\./.test(token)) return token.length > token.indexOf('...') + 3
    if (/^\d+\./.test(token)) return token.length > token.indexOf('.') + 1
    return true
  }).map(function (token) {
    return token.replace(/^\d+\.\.\./, '').replace(/^\d+\./, '')
  }).filter(Boolean)
}

function pathClear(board, fr, fc, tr, tc) {
  const dr = Math.sign(tr - fr)
  const dc = Math.sign(tc - fc)
  let r = fr + dr
  let c = fc + dc
  while (r !== tr || c !== tc) {
    if (board[r][c] && board[r][c] !== ' ') return false
    r += dr
    c += dc
  }
  return true
}

function canMove(board, piece, fr, fc, tr, tc, capture) {
  const white = piece === piece.toUpperCase()
  const kind = piece.toLowerCase()
  const dr = tr - fr
  const dc = tc - fc
  const target = board[tr][tc]
  if (target && target !== ' ' && (target === target.toUpperCase()) === white) return false

  if (kind === 'p') {
    const dir = white ? -1 : 1
    const start = white ? 6 : 1
    if (capture) return dr === dir && Math.abs(dc) === 1
    if (dc !== 0) return false
    if (dr === dir && (!target || target === ' ')) return true
    if (fr === start && dr === dir * 2 && (!target || target === ' ') && (!board[fr + dir][fc] || board[fr + dir][fc] === ' ')) return true
    return false
  }
  if (kind === 'n') return (Math.abs(dr) === 2 && Math.abs(dc) === 1) || (Math.abs(dr) === 1 && Math.abs(dc) === 2)
  if (kind === 'b') return Math.abs(dr) === Math.abs(dc) && pathClear(board, fr, fc, tr, tc)
  if (kind === 'r') return (dr === 0 || dc === 0) && pathClear(board, fr, fc, tr, tc)
  if (kind === 'q') return ((Math.abs(dr) === Math.abs(dc)) || dr === 0 || dc === 0) && pathClear(board, fr, fc, tr, tc)
  if (kind === 'k') return Math.max(Math.abs(dr), Math.abs(dc)) === 1
  return false
}

function applySan(board, turn, rawSan) {
  let san = String(rawSan || '').trim()
  san = san.replace(/[!?]+/g, '').replace(/[+#]+$/g, '')
  if (!san || san === '--') return { board: board, turn: turn, ok: false }

  const white = turn === 'w'
  const home = white ? 7 : 0
  if (san === 'O-O' || san === '0-0') {
    board[home][6] = board[home][4]
    board[home][4] = ' '
    board[home][5] = board[home][7]
    board[home][7] = ' '
    return { board: board, turn: white ? 'b' : 'w', ok: true }
  }
  if (san === 'O-O-O' || san === '0-0-0') {
    board[home][2] = board[home][4]
    board[home][4] = ' '
    board[home][3] = board[home][0]
    board[home][0] = ' '
    return { board: board, turn: white ? 'b' : 'w', ok: true }
  }

  const targetMatch = san.match(/([a-h][1-8])(?:=([QRBN]))?$/)
  if (!targetMatch) return { board: board, turn: turn, ok: false }

  const targetSquare = targetMatch[1]
  const promotion = targetMatch[2] || ''
  const targetIndex = san.indexOf(targetSquare)
  let prefix = san.substring(0, targetIndex)
  const capture = prefix.indexOf('x') >= 0
  prefix = prefix.replace(/x/g, '')

  let pieceKind = 'p'
  if (/^[KQRBN]/.test(prefix)) {
    pieceKind = prefix.charAt(0).toLowerCase()
    prefix = prefix.substring(1)
  }

  const tc = FILES.indexOf(targetSquare.charAt(0))
  const tr = 8 - parseInt(targetSquare.charAt(1), 10)
  const desired = white ? pieceKind.toUpperCase() : pieceKind
  const candidates = []
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      if (board[r][c] !== desired) continue
      if (prefix.length === 2 && (FILES.charAt(c) + (8 - r)) !== prefix) continue
      if (prefix.length === 1 && /[a-h]/.test(prefix) && FILES.charAt(c) !== prefix) continue
      if (prefix.length === 1 && /[1-8]/.test(prefix) && String(8 - r) !== prefix) continue
      if (canMove(board, desired, r, c, tr, tc, capture)) candidates.push({ r: r, c: c })
    }
  }
  if (!candidates.length) return { board: board, turn: turn, ok: false }

  const from = candidates[0]
  if (pieceKind === 'p' && capture && (!board[tr][tc] || board[tr][tc] === ' ')) {
    const dir = white ? -1 : 1
    board[tr - dir][tc] = ' '
  }
  board[tr][tc] = promotion ? (white ? promotion : promotion.toLowerCase()) : board[from.r][from.c]
  board[from.r][from.c] = ' '
  return { board: board, turn: white ? 'b' : 'w', ok: true }
}

// The position to solve, replayed from the game. Lichess's `initialPly` is the
// 0-based index of the last move played before the solver's turn, so the
// position comes after initialPly + 1 plies. Without one, the whole PGN is
// replayed: Lichess ends the game's PGN at the puzzle.
function fenFromPgn(pgn, initialPly) {
  let board = initialBoard()
  let turn = 'w'
  const moves = tokenizePgn(pgn)
  const lastPlyIndex = parseInt(initialPly, 10)
  const targetPly = isNaN(lastPlyIndex) ? moves.length : Math.max(0, lastPlyIndex + 1)
  let ply = 0
  for (let i = 0; i < moves.length && ply < targetPly; i++) {
    const result = applySan(board, turn, moves[i])
    if (!result.ok) continue
    board = result.board
    turn = result.turn
    ply++
  }
  if (ply === 0 && targetPly > 0) return ''
  return boardToFen(board, turn)
}

// The board and the card read the position from `game.fen`. Lichess sends the
// position to solve, side to move included, as `puzzle.fen`: that wins. Without
// it a `game.fen` is used as it is, else the position is replayed from the PGN.
function normalizePuzzle(data) {
  const puzzle = data && data.puzzle ? data : null
  if (!puzzle || !puzzle.game) return null
  const puzzleFen = puzzle.puzzle && puzzle.puzzle.fen ? String(puzzle.puzzle.fen) : ''
  if (!puzzleFen && puzzle.game.fen) return puzzle

  const fen = puzzleFen || fenFromPgn(puzzle.game.pgn, puzzle.puzzle && puzzle.puzzle.initialPly)
  if (!fen) return null
  const copy = JSON.parse(JSON.stringify(puzzle))
  copy.game.fen = fen
  return copy
}

function squareToPoint(square, boardX, boardY, squareSize, flipped) {
  const file = FILES.indexOf(square.charAt(0))
  const rank = parseInt(square.charAt(1), 10)
  if (file < 0 || rank < 1 || rank > 8) return null
  const col = flipped ? 7 - file : file
  const row = flipped ? rank - 1 : 8 - rank
  return { x: boardX + (col + 0.5) * squareSize, y: boardY + (row + 0.5) * squareSize }
}

// Whole items (the puzzle's themes) on at most `maxLines` lines of `maxChars`,
// " · " between them; from the first that does not fit on, they are left out,
// not cut.
function wrapItems(items, maxChars, maxLines) {
  const lines = []
  let line = ''
  for (let i = 0; i < items.length; i++) {
    const next = line ? line + ' · ' + items[i] : items[i]
    if (next.length <= maxChars) line = next
    else if (lines.length + 1 < maxLines && line && items[i].length <= maxChars) {
      lines.push(line)
      line = items[i]
    } else break
  }
  if (line) lines.push(line)
  // A last line of one short word goes with the one before when it can.
  if (lines.length > 1 && lines[lines.length - 1].indexOf(' ') < 0) {
    const before = lines[lines.length - 2]
    const cut = before.lastIndexOf(' · ')
    if (cut > 0 && (before.slice(cut + 3) + ' · ' + lines[lines.length - 1]).length <= maxChars) {
      lines[lines.length - 1] = before.slice(cut + 3) + ' · ' + lines[lines.length - 1]
      lines[lines.length - 2] = before.slice(0, cut)
    }
  }
  return lines
}

function wrapText(text, maxChars, maxLines) {
  const words = String(text || '').split(/\s+/).filter(Boolean)
  const lines = []
  let line = ''
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    const next = line ? line + ' ' + word : word
    if (next.length <= maxChars || !line) {
      line = next
    } else {
      lines.push(line)
      line = word
      if (lines.length >= maxLines) break
    }
  }
  if (line && lines.length < maxLines) lines.push(line)
  if (words.length && lines.length === maxLines) {
    const used = lines.join(' ').split(/\s+/).filter(Boolean).length
    if (used < words.length) lines[maxLines - 1] = lines[maxLines - 1].replace(/[.,;:]*$/, '') + '…'
  }
  return lines
}

// Coordinates and sizes worked out in code go into the drawing with two decimals.
function px(value) {
  return value.toFixed(2)
}

// One <text> per line, `lineHeight` apart, the first line's baseline at y.
function TextLines({ lines, x, y, size, color, anchor = 'start', lineHeight, weight }) {
  const family = weight === 'bold' ? 'PTSans-Bold.ttf' : 'PTSans-Regular.ttf'
  return lines.map(function (line, i) {
    return (
      <text x={px(x)} y={px(y + i * lineHeight)} fontFamily={family} fontSize={px(size)} fill={color} textAnchor={anchor}>
        {line}
      </text>
    )
  })
}

// The faint pawn watermark in the corner of the info card.
function PawnIcon({ x, y, size, color, opacity }) {
  const s = size
  // A point `dx`, `dy` icon sizes away from the icon's centre, as path data.
  const at = (dx, dy) => px(x + s * dx) + ' ' + px(y + s * dy)
  return (
    <g opacity={opacity}>
      <circle cx={px(x)} cy={px(y - s * 0.26)} r={px(s * 0.16)} fill={color} />
      <path d={`M ${at(-0.21, -0.04)} C ${at(-0.18, -0.24)} ${at(0.18, -0.24)} ${at(0.21, -0.04)} L ${at(0.12, 0.22)} L ${at(-0.12, 0.22)} Z`} fill={color} />
      <rect x={px(x - s * 0.28)} y={px(y + s * 0.22)} width={px(s * 0.56)} height={px(s * 0.1)} rx={px(s * 0.04)} fill={color} />
      <rect x={px(x - s * 0.38)} y={px(y + s * 0.34)} width={px(s * 0.76)} height={px(s * 0.1)} rx={px(s * 0.05)} fill={color} />
    </g>
  )
}

// Bold Staunton-inspired silhouettes: the crown, cross, mitre and horse head
// are intentionally much larger than their bases for instant recognition.
// Drawn on a 100-unit square around 0,0; Piece scales them to the square.
function Silhouette({ kind, stroke }) {
  if (kind === 'k') {
    return (
      <>
        <path d="M-4-37H4v7h7v7H4v8H-4v-8h-7v-7h7z" />
        <path d="M-12-12H12L16 22H21v7H-21v-7h5z" />
        <rect x="-23" y="30" width="46" height="7" rx="2" />
      </>
    )
  }
  if (kind === 'q') {
    return (
      <>
        <path d="M-21-28L-10-10 0-34 10-10 21-28 15 23H22v7H-22v-7h7z" />
        <circle cx="-21" cy="-28" r="4" />
        <circle cx="0" cy="-34" r="4" />
        <circle cx="21" cy="-28" r="4" />
        <rect x="-24" y="30" width="48" height="7" rx="2" />
      </>
    )
  }
  if (kind === 'b') {
    return (
      <>
        <path d="M0-38C-22-20-19 2-9 20H9C19 2 22-20 0-38z" />
        <path d="M-11-20L11-2" fill="none" stroke={stroke} strokeWidth="4" />
        <rect x="-20" y="21" width="40" height="9" rx="2" />
        <rect x="-25" y="30" width="50" height="7" rx="2" />
      </>
    )
  }
  // The knight.
  return (
    <>
      <path d="M-20 23H19L13 4C21-22 6-38-12-29l4 12-10 16z" />
      <path d="M-7-28L-20-38-16-13" />
      <circle cx="7" cy="-17" r="3" fill={stroke} stroke="none" />
      <rect x="-24" y="23" width="48" height="8" rx="2" />
    </>
  )
}

function Piece({ piece, cx, cy, sq, flat }) {
  const white = piece === piece.toUpperCase()
  // On e-paper the pieces are pure white and black, with a bolder outline.
  const fill = white ? (flat ? '#ffffff' : '#fffaf0') : (flat ? '#000000' : '#14212a')
  const stroke = white ? (flat ? '#000000' : '#26323a') : (flat ? '#ffffff' : '#f7ead7')
  const kind = piece.toLowerCase()
  const u = sq * 0.1
  // A point `dx`, `dy` tenths of a square away from the square's centre, as path data.
  const at = (dx, dy) => px(cx + u * dx) + ' ' + px(cy + u * dy)

  // Every piece's outline is this many pixels wide.
  const outline = flat ? Math.max(1.3, sq * 0.03) : Math.max(0.8, sq * 0.016)

  let shapes
  if (kind === 'k' || kind === 'q' || kind === 'b' || kind === 'n') {
    // The scale applies to stroke widths too, so the silhouettes get the
    // outline divided by it.
    const scale = sq * 0.01
    shapes = (
      <g transform={`translate(${px(cx)} ${px(cy)}) scale(${scale.toFixed(3)})`} strokeWidth={(outline / scale).toFixed(3)}>
        <Silhouette kind={kind} stroke={stroke} />
      </g>
    )
  } else {
    // The pawn, the rook, and a plain figure for a letter the FEN should not
    // hold, each standing on the same base.
    let figure
    if (kind === 'p') {
      figure = (
        <>
          <circle cx={px(cx)} cy={px(cy - u * 2.15)} r={px(u * 0.88)} />
          <path d={`M ${at(-1.35, 2.5)} L ${at(1.35, 2.5)} L ${at(0.85, -1.05)} Q ${at(0, -1.55)} ${at(-0.85, -1.05)} Z`} />
        </>
      )
    } else if (kind === 'r') {
      figure = (
        <>
          <path d={`M ${at(-1.25, 2.45)} L ${at(1.25, 2.45)} L ${at(0.86, -1.5)} L ${at(-0.86, -1.5)} Z`} />
          <path d={`M ${at(-1.15, -1.5)} L ${at(-1.15, -2.35)} L ${at(-0.52, -2.35)} L ${at(-0.52, -1.88)} L ${at(0.52, -1.88)} L ${at(0.52, -2.35)} L ${at(1.15, -2.35)} L ${at(1.15, -1.5)} Z`} />
        </>
      )
    } else {
      figure = (
        <>
          <path d={`M ${at(-1.3, 2.45)} L ${at(1.3, 2.45)} L ${at(0.92, -0.45)} L ${at(0, -2.85)} L ${at(-0.92, -0.45)} Z`} />
          <path d={`M ${at(-0.48, -1.65)} L ${at(0.5, -0.6)}`} fill="none" stroke={stroke} strokeWidth={px(Math.max(1.5, sq * 0.03))} />
        </>
      )
    }
    shapes = (
      <>
        {figure}
        <rect x={px(cx - u * 1.65)} y={px(cy + u * 2.42)} width={px(u * 3.3)} height={px(u * 0.42)} rx={px(u * 0.14)} />
      </>
    )
  }

  return (
    <g fill={fill} stroke={stroke} strokeWidth={px(outline)} strokeLinejoin="round">
      {shapes}
    </g>
  )
}

function Board({ params, puzzle, revealed }) {
  const fen = parseFen(puzzle.game && puzzle.game.fen)
  const flipped = params.autoOrient && fen.turn === 'b'
  const flat = params.flat
  const boardX = params.boardX
  const boardY = params.boardY
  const boardSize = params.boardSize
  const sq = boardSize / 8
  const firstMove = puzzle.puzzle && puzzle.puzzle.solution ? puzzle.puzzle.solution[0] : ''
  const from = firstMove ? firstMove.substring(0, 2) : ''
  const to = firstMove ? firstMove.substring(2, 4) : ''
  const fromPoint = revealed ? squareToPoint(from, boardX, boardY, sq, flipped) : null
  const toPoint = revealed ? squareToPoint(to, boardX, boardY, sq, flipped) : null

  // The squares, with the first move's two squares marked once revealed: on
  // a screen a tint and a line, on e-paper a bold line in a white edge.
  const squares = []
  const marks = []
  let hatch = ''
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const file = flipped ? 7 - col : col
      const rankIndex = flipped ? 7 - row : row
      const squareName = FILES.charAt(file) + (8 - rankIndex)
      const dark = (row + col) % 2 === 1
      const x = boardX + col * sq
      const y = boardY + row * sq
      // On e-paper the light squares are the board's own color under them
      // (one rect: no seams between squares).
      if (dark && params.hatch) hatch += hatchPath(x, y, sq, 5)
      else if (!flat || dark) squares.push(<rect x={px(x)} y={px(y)} width={px(sq)} height={px(sq)} fill={dark ? params.darkSquare : params.lightSquare} />)
      if (revealed && (squareName === from || squareName === to)) {
        if (flat) {
          const w = Math.max(3, sq * 0.08)
          const inset = sq * 0.04 + w / 2
          marks.push(<rect x={px(x + inset)} y={px(y + inset)} width={px(sq - inset * 2)} height={px(sq - inset * 2)} fill="none" stroke="#ffffff" strokeWidth={px(w + Math.max(2, sq * 0.04))} />)
          marks.push(<rect x={px(x + inset)} y={px(y + inset)} width={px(sq - inset * 2)} height={px(sq - inset * 2)} fill="none" stroke={params.accent} strokeWidth={px(w)} />)
        } else {
          squares.push(<rect x={px(x + sq * 0.06)} y={px(y + sq * 0.06)} width={px(sq * 0.88)} height={px(sq * 0.88)} fill={params.accent} opacity="0.18" />)
          squares.push(<rect x={px(x + sq * 0.08)} y={px(y + sq * 0.08)} width={px(sq * 0.84)} height={px(sq * 0.84)} fill="none" stroke={params.accent} strokeWidth={px(Math.max(2, sq * 0.045))} />)
        }
      }
    }
  }
  if (hatch) squares.push(<path d={hatch} fill="none" stroke="#000000" strokeWidth={px(Math.max(1, sq * 0.028))} />)

  // The files and ranks in the squares' corners, where they can be read (a
  // square under 32 px has no room for them at 12 px). On e-paper each is
  // solid: on a colored square in white, on a hatched one on a white patch.
  const coordinates = []
  if (params.showCoordinates && sq >= 32) {
    const coordSize = clamp(sq * 0.22, 12, 20)
    const label = function (text, x, y, dark) {
      if (!flat) {
        return <text x={px(x)} y={px(y)} fontFamily="PTSans-Bold.ttf" fontSize={px(coordSize)} fill={params.coordinate} opacity="0.62">{text}</text>
      }
      const patch = dark && params.hatch
        ? <rect x={px(x - coordSize * 0.12)} y={px(y - coordSize * 0.82)} width={px(coordSize * 0.78)} height={px(coordSize * 1.0)} fill="#ffffff" />
        : null
      const fill = dark && !params.hatch ? params.lightSquare : params.hatch ? '#000000' : params.darkSquare
      return <>{patch}<text x={px(x)} y={px(y)} fontFamily="PTSans-Bold.ttf" fontSize={px(coordSize)} fill={fill}>{text}</text></>
    }
    for (let i = 0; i < 8; i++) {
      const fileLabel = flipped ? FILES.charAt(7 - i) : FILES.charAt(i)
      const rankLabel = flipped ? String(i + 1) : String(8 - i)
      coordinates.push(label(fileLabel, boardX + i * sq + sq * 0.08, boardY + boardSize - sq * 0.08, (7 + i) % 2 === 1))
      coordinates.push(label(rankLabel, boardX + sq * 0.08, boardY + i * sq + coordSize + sq * 0.06, i % 2 === 1))
    }
  }

  const pieces = []
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const piece = fen.board[row][col]
      if (!piece) continue
      const boardCol = flipped ? 7 - col : col
      const boardRow = flipped ? 7 - row : row
      const cx = boardX + (boardCol + 0.5) * sq
      const cy = boardY + (boardRow + 0.5) * sq
      pieces.push(<Piece piece={piece} cx={cx} cy={cy} sq={sq} flat={flat} />)
    }
  }

  // Once revealed, an arrow along the first move: on a screen with a soft
  // shadow, on e-paper solid and in a white edge, so it stands out on any square.
  let arrow = null
  if (fromPoint && toPoint) {
    const angle = Math.atan2(toPoint.y - fromPoint.y, toPoint.x - fromPoint.x)
    const head = sq * (flat ? 0.24 : 0.18)
    const endX = toPoint.x - Math.cos(angle) * sq * 0.26
    const endY = toPoint.y - Math.sin(angle) * sq * 0.26
    const startX = fromPoint.x + Math.cos(angle) * sq * 0.26
    const startY = fromPoint.y + Math.sin(angle) * sq * 0.26
    // The shaft stops where the head starts, so the head's tip stays sharp.
    const shaftX = endX - Math.cos(angle) * head * 0.6
    const shaftY = endY - Math.sin(angle) * head * 0.6
    const leftX = endX - Math.cos(angle) * head - Math.cos(angle + Math.PI / 2) * head * 0.72
    const leftY = endY - Math.sin(angle) * head - Math.sin(angle + Math.PI / 2) * head * 0.72
    const rightX = endX - Math.cos(angle) * head - Math.cos(angle - Math.PI / 2) * head * 0.72
    const rightY = endY - Math.sin(angle) * head - Math.sin(angle - Math.PI / 2) * head * 0.72
    const points = `${px(endX)},${px(endY)} ${px(leftX)},${px(leftY)} ${px(rightX)},${px(rightY)}`
    if (flat) {
      const w = Math.max(4, sq * 0.11)
      const edge = Math.max(2, sq * 0.05)
      arrow = (
        <>
          <line x1={px(startX)} y1={px(startY)} x2={px(shaftX)} y2={px(shaftY)} stroke="#ffffff" strokeWidth={px(w + edge * 2)} strokeLinecap="round" />
          <polygon points={points} fill="#ffffff" stroke="#ffffff" strokeWidth={px(edge * 2)} strokeLinejoin="round" />
          <line x1={px(startX)} y1={px(startY)} x2={px(shaftX)} y2={px(shaftY)} stroke={params.accent} strokeWidth={px(w)} strokeLinecap="round" />
          <polygon points={points} fill={params.accent} />
        </>
      )
    } else {
      arrow = (
        <>
          <line x1={px(startX + sq * 0.02)} y1={px(startY + sq * 0.02)} x2={px(endX + sq * 0.02)} y2={px(endY + sq * 0.02)} stroke="#08131b" strokeWidth={px(Math.max(3, sq * 0.1))} opacity="0.22" />
          <line x1={px(startX)} y1={px(startY)} x2={px(endX)} y2={px(endY)} stroke={params.accent} strokeWidth={px(Math.max(3, sq * 0.085))} />
          <polygon points={points} fill={params.accent} />
        </>
      )
    }
  }

  return (
    <>
      {/* Shadow, frame and inner rim around the board (on e-paper, the frame alone) */}
      {flat ? null : <rect x={px(boardX - boardSize * 0.045)} y={px(boardY + boardSize * 0.035)} width={px(boardSize * 1.09)} height={px(boardSize * 1.03)} rx={px(sq * 0.28)} fill="#05101a" opacity="0.28" />}
      <rect x={px(boardX - boardSize * 0.032)} y={px(boardY - boardSize * 0.032)} width={px(boardSize * 1.064)} height={px(boardSize * 1.064)} rx={px(sq * 0.22)} fill={flat ? '#000000' : '#0b1621'} />
      {flat ? null : <rect x={px(boardX - boardSize * 0.018)} y={px(boardY - boardSize * 0.018)} width={px(boardSize * 1.036)} height={px(boardSize * 1.036)} rx={px(sq * 0.16)} fill="#d8c6a6" opacity="0.28" />}
      {flat ? <rect x={px(boardX)} y={px(boardY)} width={px(boardSize)} height={px(boardSize)} fill={params.lightSquare} /> : null}
      {squares}
      <rect x={px(boardX)} y={px(boardY)} width={px(boardSize)} height={px(boardSize)} fill="none" stroke={flat ? '#000000' : '#13202a'} strokeWidth={px(Math.max(1.5, sq * 0.026))} />
      {coordinates}
      {pieces}
      {marks}
      {arrow}
    </>
  )
}

function InfoCard({ params, puzzle, revealed }) {
  const x = params.infoX
  const y = params.infoY
  const w = params.infoW
  const h = params.infoH
  const pad = params.infoPad
  const tw = w - pad * 2
  const base = Math.min(w, h)
  const puzzleData = puzzle.puzzle || {}
  const fen = parseFen(puzzle.game && puzzle.game.fen)
  const side = fen.turn === 'b' ? 'Black' : 'White'
  const meta = []
  if (puzzleData.rating) meta.push('Rated ' + puzzleData.rating)
  if (puzzleData.id) meta.push('#' + puzzleData.id)
  if (puzzle.notice) meta.push('Sample')
  const solution = (puzzleData.solution || []).map(moveToText).filter(Boolean)
  const themes = params.showThemes && puzzleData.themes && puzzleData.themes.length
    ? puzzleData.themes.slice(0, 4).map(titleCaseTheme)
    : []
  const wrapped = function (text, size, em, maxLines) {
    return wrapText(text, Math.max(6, Math.floor(tw / (size * em))), maxLines)
  }
  const cut = function (lines) {
    return lines.length > 0 && lines[lines.length - 1].endsWith('…')
  }

  // The card at `k` times its sizes, with the parts it keeps: each part's
  // lines and where the next starts. A small card (a watch's band, a 2.8"
  // panel's column) takes the largest sizes at which the title and the task
  // are whole and everything fits above the themes; failing that, it leaves
  // out the themes, then the hint (keeping the themes where they fit), then
  // both, then the rating, so nothing is drawn over anything else and no
  // sentence is cut. No word is set under 11 px: a card with no room for a
  // part leaves it out rather than shrinking it further. A card with room to
  // spare (a wide band under a portrait board, a tall column beside a
  // landscape one) takes larger sizes, up to half again.
  const plan = function (k, keep) {
    const titleSize = Math.max(14, clamp(base * 0.105, 22, 48) * Math.min(k, titleK))
    const small = Math.max(11, clamp(base * 0.052, 12, 22) * k)
    const body = Math.max(12, clamp(base * 0.064, 15, 28) * k)
    const themeSize = Math.max(11, clamp(small * 0.85, 10, 18) * Math.min(1, k * 1.15))
    const p = { titleSize, small, body, themeSize, parts: [], whole: true }
    let cursor = 0
    const titleLines = wrapped(params.title, titleSize, 0.52, 2)
    if (cut(titleLines)) p.whole = false
    p.titleLines = titleLines
    cursor += titleLines.length * titleSize * 1.05 + small * 0.6
    if (keep.meta && meta.length) {
      // Wrapped like the rest of the card's text (digits and short words: half
      // the font size a character), and no line starts or ends with a separator.
      p.metaLines = wrapped(meta.join(' · '), small, 0.5, 2).map(function (line) {
        return line.replace(/^·\s*/, '').replace(/\s*·(…?)$/, '$1')
      })
      p.metaAt = cursor
      cursor += (p.metaLines.length - 1) * small * 1.2 + small * 1.7
    }
    p.ruleAt = cursor
    cursor += pad * 0.9
    p.restAt = cursor
    if (revealed) {
      p.headline = solution.length ? 'Solution: ' + solution[0] : 'Solution revealed'
      // One line, in bold: whole, or the card is at a smaller size.
      if (p.headline.length * body * 0.48 > tw) p.whole = false
      cursor += body * 1.65
      if (solution.length > 1) {
        p.solutionLines = wrapped(solution.join('  '), small, 0.55, 3)
        cursor += p.solutionLines.length * small * 1.28 + small * 0.6
      }
      if (keep.hint) {
        p.noteLines = wrapped('The arrow marks the first move. Calculate the full line, then compare it with the continuation.', small, 0.54, 4)
        if (cut(p.noteLines)) p.whole = false
        cursor += p.noteLines.length * small * 1.28
      } else cursor -= small * 0.6
    } else {
      p.promptLines = wrapped(side + ' to move. Find the strongest continuation.', body, 0.54, 4)
      if (cut(p.promptLines)) p.whole = false
      cursor += p.promptLines.length * body * 1.22
      if (keep.hint) {
        p.hintLines = wrapped('Tap the puzzle or press a button to reveal or hide the solution.', small, 0.54, 4)
        if (cut(p.hintLines)) p.whole = false
        cursor += small + p.hintLines.length * small * 1.28
      }
    }
    if (keep.themes && themes.length) {
      p.themeLines = wrapItems(themes, Math.max(6, Math.floor(tw / (themeSize * 0.54))), 2)
      if (p.themeLines.length) cursor += small * 0.8 + p.themeLines.length * themeSize * 1.2
      else p.themeLines = null
    }
    p.fits = cursor <= h - pad * 2
    return p
  }
  const keeps = [
    { meta: true, hint: true, themes: true },
    { meta: true, hint: true, themes: false },
    { meta: true, hint: false, themes: true },
    { meta: true, hint: false, themes: false },
    { meta: false, hint: false, themes: false },
  ]
  // A title too long to be whole anywhere is cut, at the largest size that fits.
  let chosen = null
  const most = 1.5
  // The title no larger than it stays whole at (two lines); the rest of the
  // card may grow past it.
  let titleK = most
  while (titleK > 0.5 && cut(wrapped(params.title, Math.max(14, clamp(base * 0.105, 22, 48) * titleK), 0.52, 2))) titleK -= 0.05
  for (let pass = 0; pass < 2 && !chosen; pass++) {
    for (let i = 0; i < keeps.length && !chosen; i++) {
      for (let k = most; k >= 0.5 && !chosen; k -= 0.05) {
        const p = plan(k, keeps[i])
        if (p.fits && (p.whole || pass === 1)) chosen = p
      }
    }
  }
  if (!chosen) chosen = plan(0.5, keeps[keeps.length - 1])
  const { titleSize, small, body, themeSize } = chosen

  // The card's text, top to bottom, where the plan put it.
  const top = y + pad
  const content = []
  content.push(<TextLines lines={chosen.titleLines} x={x + pad} y={top + titleSize} size={titleSize} color={params.ink} lineHeight={titleSize * 1.05} weight="bold" />)
  if (chosen.metaLines) {
    content.push(<TextLines lines={chosen.metaLines} x={x + pad} y={top + chosen.metaAt + small} size={small} color={params.muted} lineHeight={small * 1.2} weight="regular" />)
  }
  content.push(<line x1={px(x + pad)} y1={px(top + chosen.ruleAt)} x2={px(x + w - pad)} y2={px(top + chosen.ruleAt)} stroke={params.rule} strokeWidth={params.flat ? '1.5' : '1.4'} />)
  let cursor = top + chosen.restAt
  if (revealed) {
    content.push(<TextLines lines={[chosen.headline]} x={x + pad} y={cursor + body} size={body} color={params.accent} lineHeight={body * 1.2} weight="bold" />)
    cursor += body * 1.65
    if (chosen.solutionLines) {
      content.push(<TextLines lines={chosen.solutionLines} x={x + pad} y={cursor + small} size={small} color={params.soft} lineHeight={small * 1.28} weight="regular" />)
      cursor += chosen.solutionLines.length * small * 1.28 + small * 0.6
    }
    if (chosen.noteLines) {
      content.push(<TextLines lines={chosen.noteLines} x={x + pad} y={cursor + small} size={small} color={params.muted} lineHeight={small * 1.28} weight="regular" />)
    }
  } else {
    content.push(<TextLines lines={chosen.promptLines} x={x + pad} y={cursor + body} size={body} color={params.ink} lineHeight={body * 1.22} weight="bold" />)
    cursor += chosen.promptLines.length * body * 1.22 + small
    if (chosen.hintLines) {
      content.push(<TextLines lines={chosen.hintLines} x={x + pad} y={cursor + small} size={small} color={params.muted} lineHeight={small * 1.28} weight="regular" />)
    }
  }

  // The themes sit at the bottom of the card.
  if (chosen.themeLines) {
    const lines = chosen.themeLines
    const startY = y + h - pad - (lines.length - 1) * themeSize * 1.2
    content.push(<TextLines lines={lines} x={x + pad} y={startY} size={themeSize} color={params.tags} lineHeight={themeSize * 1.2} weight="regular" />)
  }

  if (params.flat) {
    // On e-paper: white paper in a black line, the accent bar, the words.
    const line = Math.max(1.5, pad * 0.12)
    return (
      <>
        <rect x={px(x + line / 2)} y={px(y + line / 2)} width={px(w - line)} height={px(h - line)} rx={px(pad * 0.65)} fill="#ffffff" stroke="#000000" strokeWidth={px(line)} />
        <rect x={px(x)} y={px(y)} width={px(Math.max(4, pad * 0.28))} height={px(h)} rx={px(pad * 0.18)} fill={params.accent} />
        {content}
      </>
    )
  }
  return (
    <>
      {/* Shadow, paper, accent bar, a dot and the pawn watermark */}
      <rect x={px(x + pad * 0.18)} y={px(y + pad * 0.26)} width={px(w)} height={px(h)} rx={px(pad * 0.68)} fill="#05101a" opacity="0.22" />
      <rect x={px(x)} y={px(y)} width={px(w)} height={px(h)} rx={px(pad * 0.65)} fill="url(#paper)" />
      <rect x={px(x)} y={px(y)} width={px(Math.max(4, pad * 0.28))} height={px(h)} rx={px(pad * 0.18)} fill={params.accent} />
      <circle cx={px(x + w - pad * 0.9)} cy={px(y + pad * 1.05)} r={px(pad * 0.32)} fill={params.accent} opacity="0.16" />
      <PawnIcon x={x + w - pad * 1.4} y={y + h - pad * 1.35} size={Math.min(w, h) * 0.55} color={params.accent} opacity={0.08} />
      {content}
    </>
  )
}

function renderPuzzle(W, H, config, puzzle, revealed, look) {
  const m = Math.min(W, H)
  // A small panel's margins are smaller, so its card has room for words.
  const pad = clamp(m * 0.045, 8, 54)
  const gap = clamp(m * 0.035, 8, 42)
  const portrait = H > W
  const params = paletteOf(look, config)

  if (portrait) {
    // Give the board most of the screen width and height; the information card
    // uses the remaining full-width band below it, a quarter of the height
    // (80 px at least).
    params.boardSize = Math.min(W - pad * 2, H - pad * 2 - gap - Math.max(H * 0.24, 80))
    params.boardX = (W - params.boardSize) / 2
    params.boardY = pad
    params.infoX = pad
    params.infoY = params.boardY + params.boardSize + gap
    params.infoW = W - pad * 2
    params.infoH = H - params.infoY - pad
  } else {
    // Reserve only a readable minimum for the side card, so the board can
    // grow to nearly the full display height on wide panels.
    // A card under 110 px wide wraps a word a line.
    const minInfoWidth = Math.max(m * 0.32, W * 0.21, Math.min(110, W * 0.36))
    params.boardSize = Math.min(H - pad * 2, W - pad * 2 - gap - minInfoWidth)
    params.boardX = pad
    params.boardY = (H - params.boardSize) / 2
    params.infoX = params.boardX + params.boardSize + gap
    params.infoY = pad
    params.infoW = W - params.infoX - pad
    params.infoH = H - pad * 2
  }
  params.infoPad = clamp(Math.min(params.infoW, params.infoH) * 0.075, 8, 34)

  const bgTop = hex(config.backgroundTop, '#11243a')
  const bgBottom = hex(config.backgroundBottom, '#213b45')
  const boardCx = params.boardX + params.boardSize * 0.5
  const boardCy = params.boardY + params.boardSize * 0.5
  const glowR = params.boardSize * 0.8

  if (params.flat) {
    // E-paper: white, the board and the card, no glow, shadow or vignette.
    return (
      <svg xmlns="http://www.w3.org/2000/svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
        <rect x="0" y="0" width={W} height={H} fill="#ffffff" />
        <Board params={params} puzzle={puzzle} revealed={revealed} />
        <InfoCard params={params} puzzle={puzzle} revealed={revealed} />
      </svg>
    )
  }

  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
      <defs>
        <linearGradient id="bg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2={H}>
          <stop offset="0" stopColor={bgTop} />
          <stop offset="1" stopColor={bgBottom} />
        </linearGradient>
        <linearGradient id="paper" gradientUnits="userSpaceOnUse" x1={px(params.infoX)} y1={px(params.infoY)} x2={px(params.infoX + params.infoW)} y2={px(params.infoY + params.infoH)}>
          <stop offset="0" stopColor="#fff7e8" />
          <stop offset="1" stopColor="#eadcc4" />
        </linearGradient>
        <radialGradient id="boardGlow" gradientUnits="userSpaceOnUse" cx={px(boardCx)} cy={px(boardCy)} r={px(glowR)}>
          <stop offset="0" stopColor={params.accent} stopOpacity="0.34" />
          <stop offset="0.55" stopColor={params.accent} stopOpacity="0.12" />
          <stop offset="1" stopColor={params.accent} stopOpacity="0" />
        </radialGradient>
        <radialGradient id="cornerGlow" gradientUnits="userSpaceOnUse" cx={W} cy="0" r={px(m * 0.52)}>
          <stop offset="0" stopColor="#f4dca7" stopOpacity="0.24" />
          <stop offset="1" stopColor="#f4dca7" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="vignette" gradientUnits="userSpaceOnUse" cx={px(W * 0.5)} cy={px(H * 0.5)} r={px(Math.max(W, H) * 0.74)}>
          <stop offset="0.58" stopColor="#07111b" stopOpacity="0" />
          <stop offset="1" stopColor="#07111b" stopOpacity="0.38" />
        </radialGradient>
      </defs>
      <rect x="0" y="0" width={W} height={H} fill="url(#bg)" />
      <rect x="0" y="0" width={W} height={H} fill="url(#cornerGlow)" />
      <circle cx={px(boardCx)} cy={px(boardCy)} r={px(glowR)} fill="url(#boardGlow)" />
      <circle cx={px(W - pad * 1.2)} cy={px(pad * 1.15)} r={px(m * 0.18)} fill={params.accent} opacity="0.12" />
      <circle cx={px(pad * 0.8)} cy={px(H - pad * 0.6)} r={px(m * 0.22)} fill="#ffffff" opacity="0.035" />
      <Board params={params} puzzle={puzzle} revealed={revealed} />
      <InfoCard params={params} puzzle={puzzle} revealed={revealed} />
      <rect x="0" y="0" width={W} height={H} fill="url(#vignette)" />
    </svg>
  )
}

// A round panel: the board in the square inside the circle, whose move it is
// (or the solution) in the arc above, the themes and the rating in the arc
// below, each line as wide as the circle is where it stands.
function renderRound(W, H, config, puzzle, revealed, look) {
  const m = Math.min(W, H)
  const u = m / 466
  const cx = W / 2
  const cy = H / 2
  const rim = m / 2 - 12
  const chord = function (y) {
    const dy = Math.abs(y - cy)
    return 2 * Math.sqrt(Math.max(0, rim * rim - dy * dy))
  }
  const params = paletteOf(look, config)
  // The board and its frame (3.2% of it each side) inside the square.
  params.boardSize = Math.floor((rim * Math.SQRT2) / 1.064)
  params.boardX = (W - params.boardSize) / 2
  params.boardY = (H - params.boardSize) / 2
  const frameTop = params.boardY - params.boardSize * 0.032
  const frameBottom = params.boardY + params.boardSize * 1.032

  const puzzleData = puzzle.puzzle || {}
  const fen = parseFen(puzzle.game && puzzle.game.fen)
  const side = fen.turn === 'b' ? 'Black' : 'White'
  const solution = (puzzleData.solution || []).map(moveToText).filter(Boolean)
  const small = Math.max(14, Math.round(15 * u))
  const big = Math.max(17, Math.round(21 * u))
  // One line that fits the circle with its top at `y - size`: about half the
  // font size a character, a little more in bold. Where the circle is too
  // narrow for all of it, smaller down to `least`, then cut.
  const fits = function (text, y, size, bold) {
    return String(text).length <= chord(y - size) / (size * (bold ? 0.56 : 0.47))
  }
  const line = function (text, y, size, color, bold, least) {
    let s = size
    while (s > (least || size) && !fits(text, y, s, bold)) s -= 1
    const chars = Math.max(6, Math.floor(chord(y - s) / (s * (bold ? 0.56 : 0.47))))
    return <TextLines lines={wrapText(text, chars, 1)} x={cx} y={y} size={s} color={color} anchor="middle" lineHeight={s} weight={bold ? 'bold' : 'regular'} />
  }
  // Whole items (the themes) on one line: as many as fit at `least` or larger.
  const items = function (list, y, size, color, least) {
    for (let n = list.length; n > 1; n--) {
      const text = list.slice(0, n).join(' · ')
      if (fits(text, y, least, false)) return line(text, y, size, color, false, least)
    }
    return line(list[0], y, size, color, false, least)
  }

  const headY = frameTop - 10 * u
  const titleY = headY - big - 2 * u
  const headline = revealed
    ? (solution.length ? 'Solution: ' + solution[0] : 'Solution revealed')
    : side + ' to move'
  const meta = []
  if (puzzleData.rating) meta.push('Rated ' + puzzleData.rating)
  if (puzzle.notice) meta.push('Sample')
  else if (puzzleData.id) meta.push('#' + puzzleData.id)
  const firstY = frameBottom + 14 * u + small
  const secondY = firstY + small * 1.35
  // Below: the line that follows once revealed, else the themes; then the rating.
  const followUp = revealed && solution.length > 1 ? solution.join('  ') : ''
  const themes = !followUp && params.showThemes && puzzleData.themes && puzzleData.themes.length ? puzzleData.themes.slice(0, 3).map(titleCaseTheme) : []
  const below = followUp || themes.length > 0

  const bgTop = hex(config.backgroundTop, '#11243a')
  const bgBottom = hex(config.backgroundBottom, '#213b45')
  const flat = params.flat
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
      <defs>
        <linearGradient id="bg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2={H}>
          <stop offset="0" stopColor={bgTop} />
          <stop offset="1" stopColor={bgBottom} />
        </linearGradient>
        <radialGradient id="boardGlow" gradientUnits="userSpaceOnUse" cx={px(cx)} cy={px(cy)} r={px(m / 2)}>
          <stop offset="0" stopColor={params.accent} stopOpacity="0.3" />
          <stop offset="0.7" stopColor={params.accent} stopOpacity="0.1" />
          <stop offset="1" stopColor={params.accent} stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect x="0" y="0" width={W} height={H} fill={flat ? '#ffffff' : 'url(#bg)'} />
      {flat ? null : <circle cx={px(cx)} cy={px(cy)} r={px(m / 2)} fill="url(#boardGlow)" />}
      {line(params.title, titleY, small, flat ? '#000000' : '#b8c4c4', false, 11)}
      {line(headline, headY, big, revealed ? params.accent : flat ? '#000000' : '#f6eedd', true, 14)}
      <Board params={params} puzzle={puzzle} revealed={revealed} />
      {followUp ? line(followUp, firstY, small, flat ? '#000000' : '#f6eedd', false, 12) : null}
      {themes.length ? items(themes, firstY, small, flat ? '#000000' : '#d8c6a6', 12) : null}
      {meta.length ? line(meta.join(' · '), below ? secondY : firstY, small, flat ? '#000000' : '#b8c4c4', false, 12) : null}
    </svg>
  )
}

export function get(app, context) {
  const W = context.imageWidth || app.frame.width
  const H = context.imageHeight || app.frame.height
  const url = String(app.state.puzzleUrl || '').trim() || 'https://lichess.org/api/puzzle/daily'
  let puzzle = null

  try {
    puzzle = normalizePuzzle(frameos.fetchJson(url))
  } catch (error) {
    puzzle = null
  }

  if (!puzzle) {
    puzzle = SAMPLE_PUZZLE
  }

  const puzzleId = String((puzzle.puzzle && puzzle.puzzle.id) || (puzzle.game && puzzle.game.id) || (puzzle.game && puzzle.game.fen) || 'daily')
  const saved = app.state.lichessPuzzleOfTheDay || {}
  const revealed = saved.puzzleId === puzzleId && saved.revealed === true

  frameos.setState('lichessPuzzleOfTheDay', {
    puzzleId: puzzleId,
    seen: true,
    revealed: revealed,
    lastEvent: context.event || 'render'
  })

  const look = lookOf(app.frame)
  const picture = context.round === true
    ? renderRound(W, H, app.state, puzzle, revealed, look)
    : renderPuzzle(W, H, app.state, puzzle, revealed, look)
  // A tap anywhere on the puzzle shows or hides the solution, as a frame's
  // button does (onEvent below): a touch screen whose only key is
  // the screen's has no other way.
  return (
    <div className={`relative w-[${W}px] h-[${H}px]`}>
      {picture}
      <div className={`absolute left-0 top-0 w-[${W}px] h-[${H}px]`}
        onClick={() => frameos.setState('lichessPuzzleOfTheDay', { puzzleId: puzzleId, seen: true, revealed: !revealed, lastEvent: 'tap' })} />
    </div>
  )
}

// A frame's button shows or hides the solution.
export function onEvent(app, context) {
  if (context.event !== 'button' || context.payload?.action !== 'press') return false
  const saved = app.state.lichessPuzzleOfTheDay || {}
  frameos.setState('lichessPuzzleOfTheDay', {
    puzzleId: saved.puzzleId || '',
    seen: true,
    revealed: !saved.revealed,
    lastEvent: 'button'
  })
  return true
}
