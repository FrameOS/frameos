// Drawing the cards: faces, backs, empty places. Sizes in pixels of the
// drawing they go in; suits are shapes in a 100x100 box (no font has them
// everywhere).
import { suitOf, rankOf, isRed } from './logic'

const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']

const SUITS = [
  // spades
  'M50 6 C80 30 94 46 94 61 C94 75 83 83 71 83 C62 83 56 79 53 73 L58 95 H42 L47 73 C44 79 38 83 29 83 C17 83 6 75 6 61 C6 46 20 30 50 6 Z',
  // hearts
  'M50 90 C20 66 6 50 6 32 C6 18 17 8 30 8 C39 8 46 13 50 21 C54 13 61 8 70 8 C83 8 94 18 94 32 C94 50 80 66 50 90 Z',
  // diamonds
  'M50 4 L88 50 L50 96 L12 50 Z',
  // clubs: drawn as three circles and a stem, below
  '',
]

// One suit at (x, y), `size` across. High contrast draws the red suits as
// outlines, so red and black still differ without color.
export const Suit = ({ t, suit, x, y, size }) => {
  const s = size / 100
  const red = suit === 1 || suit === 2
  if (suit === 3) {
    return (
      <g transform={`translate(${x} ${y}) scale(${s})`}>
        <circle cx={50} cy={28} r={21} fill={t.black} />
        <circle cx={27} cy={60} r={21} fill={t.black} />
        <circle cx={73} cy={60} r={21} fill={t.black} />
        <polygon points="44,50 56,50 62,96 38,96" fill={t.black} />
      </g>
    )
  }
  return (
    <g transform={`translate(${x} ${y}) scale(${s})`}>
      {red && t.hollowRed
        ? <path d={SUITS[suit]} fill="none" stroke={t.black} strokeWidth={10} strokeLinejoin="round" />
        : <path d={SUITS[suit]} fill={red ? t.red : t.black} />}
    </g>
  )
}

// A card face up. `full` draws the big suit in the middle (the card is not
// covered); `lit` is the selection's frame.
export const Face = ({ t, card, x, y, w, h, full, lit }) => {
  const suit = suitOf(card)
  const color = isRed(card) && !t.hollowRed ? t.red : t.black
  const r = w * 0.08
  const font = Math.max(11, Math.round(w * 0.3))
  const edge = lit ? Math.max(3, Math.round(w * 0.06)) : 1.5
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} rx={r} fill={lit ? t.lit : t.cardEdge} />
      <rect x={x + edge} y={y + edge} width={w - edge * 2} height={h - edge * 2} rx={Math.max(1, r - edge)} fill={t.card} />
      <text x={x + w * 0.08} y={y + font * 1.0} fontSize={font} fontWeight="bold" fill={color}>{RANKS[rankOf(card)]}</text>
      <Suit t={t} suit={suit} x={x + w - w * 0.08 - font * 0.8} y={y + font * 0.2} size={font * 0.8} />
      {full ? <Suit t={t} suit={suit} x={x + w * 0.25} y={y + h * 0.4} size={w * 0.5} /> : null}
    </g>
  )
}

export const Back = ({ t, x, y, w, h }) => {
  const r = w * 0.08
  const inset = w * 0.1
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} rx={r} fill={t.backEdge} />
      <rect x={x + 1.5} y={y + 1.5} width={w - 3} height={h - 3} rx={Math.max(1, r - 1.5)} fill={t.back} />
      <rect x={x + inset} y={y + inset} width={w - inset * 2} height={h - inset * 2} fill="none" stroke={t.backLine} strokeWidth={Math.max(1.5, w * 0.03)} />
    </g>
  )
}

// An empty place: a pile's outline, with a suit or a mark in it.
export const Place = ({ t, x, y, w, h, suit, mark, lit }) => (
  <g>
    <rect x={x} y={y} width={w} height={h} rx={w * 0.08} fill={lit ? t.lit : t.slotEdge} />
    <rect x={x + 2} y={y + 2} width={w - 4} height={h - 4} rx={w * 0.07} fill={t.slot} />
    {suit !== undefined && suit !== null ? <Suit t={t.faint} suit={suit} x={x + w * 0.32} y={y + h / 2 - w * 0.18} size={w * 0.36} /> : null}
    {mark === 'again' ? <circle cx={x + w / 2} cy={y + h / 2} r={w * 0.2} fill="none" stroke={t.slotMark} strokeWidth={w * 0.06} /> : null}
  </g>
)
