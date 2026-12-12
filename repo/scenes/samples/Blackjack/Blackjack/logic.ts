// The rules of blackjack, with no drawing. A card is a number 0..51:
// rank = card % 13 (0 = ace, 1 = two ... 9 = ten, 10 = jack, 11 = queen,
// 12 = king) and suit = floor(card / 13) (0 spades, 1 hearts, 2 diamonds,
// 3 clubs). The shoe is kept as a string, one letter a card, so a game of
// eight decks stays a small piece of JSON in the scene's state.

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

export const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']

export type Hand = {
  cards: number[]
  bet: number
  done: boolean
  doubled: boolean
  split: boolean // made by a split: a 21 is no blackjack, split aces take one card
  result: string // '', 'blackjack', 'win', 'lose', 'push', 'bust'
  paid: number // what came back to the bank when it was settled
}

export type Rules = {
  decks: number
  hitSoft17: boolean
  payout: number // what a blackjack pays per unit bet: 1.5 for 3:2, 1.2 for 6:5
}

export type Game = {
  bank: number
  bet: number // the bet chosen for the next round
  shoe: string
  pos: number
  decks: number
  seed: number
  phase: string // 'bet' (nothing dealt yet), 'play', 'done'
  dealer: number[]
  hands: Hand[]
  active: number
  shuffled: boolean // the shoe was shuffled for this round
  stats: { rounds: number; won: number; lost: number; pushed: number; blackjacks: number; best: number }
}

export const MIN_BET = 5
export const MAX_HANDS = 4

export function nextRandom(game: Game): number {
  let t = (game.seed = (game.seed + 0x6d2b79f5) | 0)
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

export function shuffle(game: Game, decks: number) {
  const cards: number[] = []
  for (let d = 0; d < decks; d++) for (let c = 0; c < 52; c++) cards.push(c)
  for (let i = cards.length - 1; i > 0; i--) {
    const j = Math.floor(nextRandom(game) * (i + 1))
    const swap = cards[i]
    cards[i] = cards[j]
    cards[j] = swap
  }
  let shoe = ''
  for (const c of cards) shoe += LETTERS[c]
  game.shoe = shoe
  game.pos = 0
  game.decks = decks
}

export function draw(game: Game): number {
  if (game.pos >= game.shoe.length) shuffle(game, game.decks)
  const card = LETTERS.indexOf(game.shoe[game.pos])
  game.pos += 1
  return card
}

export const rankOf = (card: number) => card % 13
export const suitOf = (card: number) => Math.floor(card / 13)
/** A card's points: an ace counts 1 here (total() makes one of them 11 when it fits). */
export const pointsOf = (card: number) => Math.min(10, rankOf(card) + 1)

/** The best total of a hand, and whether an ace counts 11 in it (a soft hand). */
export function total(cards: number[]): { value: number; soft: boolean } {
  let sum = 0
  let aces = 0
  for (const c of cards) {
    sum += pointsOf(c)
    if (rankOf(c) === 0) aces++
  }
  if (aces && sum + 10 <= 21) return { value: sum + 10, soft: true }
  return { value: sum, soft: false }
}

export const isBlackjack = (cards: number[]) => cards.length === 2 && total(cards).value === 21

export function newGame(bank: number, seed: number, rules: Rules): Game {
  const game: Game = {
    bank,
    bet: Math.min(25, bank),
    shoe: '',
    pos: 0,
    decks: rules.decks,
    seed: seed | 0,
    phase: 'bet',
    dealer: [],
    hands: [],
    active: 0,
    shuffled: false,
    stats: { rounds: 0, won: 0, lost: 0, pushed: 0, blackjacks: 0, best: bank },
  }
  shuffle(game, rules.decks)
  return game
}

/** The cut card sits at three quarters of the shoe; a new deck count shuffles too. */
function needsShuffle(game: Game, rules: Rules) {
  return game.decks !== rules.decks || game.pos > game.shoe.length * 0.75 || game.shoe.length - game.pos < 20
}

export const canDeal = (game: Game) => game.phase !== 'play' && game.bet >= MIN_BET && game.bet <= game.bank

/** Takes the bet and deals two cards each. Ends the round at once on a blackjack. */
export function deal(game: Game, rules: Rules): boolean {
  if (!canDeal(game)) return false
  game.shuffled = false
  if (needsShuffle(game, rules)) {
    shuffle(game, rules.decks)
    game.shuffled = true
  }
  game.bank -= game.bet
  const hand: Hand = { cards: [], bet: game.bet, done: false, doubled: false, split: false, result: '', paid: 0 }
  game.hands = [hand]
  game.dealer = []
  hand.cards.push(draw(game))
  game.dealer.push(draw(game))
  hand.cards.push(draw(game))
  game.dealer.push(draw(game))
  game.active = 0
  game.phase = 'play'
  game.stats.rounds += 1
  // The dealer peeks under an ace or a ten: a dealer blackjack ends the round,
  // and so does the player's own.
  if (isBlackjack(game.dealer) || isBlackjack(hand.cards)) {
    hand.done = true
    finish(game, rules)
  }
  return true
}

export const activeHand = (game: Game): Hand | null => (game.phase === 'play' ? game.hands[game.active] || null : null)

export function canDouble(game: Game): boolean {
  const hand = activeHand(game)
  return !!hand && hand.cards.length === 2 && game.bank >= hand.bet && !(hand.split && rankOf(hand.cards[0]) === 0)
}

export function canSplit(game: Game): boolean {
  const hand = activeHand(game)
  return (
    !!hand &&
    hand.cards.length === 2 &&
    pointsOf(hand.cards[0]) === pointsOf(hand.cards[1]) &&
    game.hands.length < MAX_HANDS &&
    game.bank >= hand.bet &&
    !(hand.split && rankOf(hand.cards[0]) === 0)
  )
}

/** Moves on to the next hand that still plays, or to the dealer. */
function advance(game: Game, rules: Rules) {
  while (game.active < game.hands.length && game.hands[game.active].done) game.active++
  if (game.active >= game.hands.length) finish(game, rules)
}

function closeIfDone(game: Game, hand: Hand, rules: Rules) {
  const value = total(hand.cards).value
  if (value >= 21) hand.done = true
  // Split aces get one card each, and that is all.
  if (hand.split && rankOf(hand.cards[0]) === 0 && hand.cards.length >= 2) hand.done = true
  if (hand.done) advance(game, rules)
}

export function hit(game: Game, rules: Rules): boolean {
  const hand = activeHand(game)
  if (!hand) return false
  hand.cards.push(draw(game))
  closeIfDone(game, hand, rules)
  return true
}

export function stand(game: Game, rules: Rules): boolean {
  const hand = activeHand(game)
  if (!hand) return false
  hand.done = true
  advance(game, rules)
  return true
}

export function double(game: Game, rules: Rules): boolean {
  if (!canDouble(game)) return false
  const hand = activeHand(game) as Hand
  game.bank -= hand.bet
  hand.bet *= 2
  hand.doubled = true
  hand.cards.push(draw(game))
  hand.done = true
  advance(game, rules)
  return true
}

export function split(game: Game, rules: Rules): boolean {
  if (!canSplit(game)) return false
  const hand = activeHand(game) as Hand
  game.bank -= hand.bet
  const other: Hand = { cards: [hand.cards.pop() as number], bet: hand.bet, done: false, doubled: false, split: true, result: '', paid: 0 }
  hand.split = true
  game.hands.splice(game.active + 1, 0, other)
  hand.cards.push(draw(game))
  other.cards.push(draw(game))
  // Split aces are finished at once; so is any 21.
  if (rankOf(hand.cards[0]) === 0) {
    hand.done = true
    other.done = true
    advance(game, rules)
    return true
  }
  if (total(other.cards).value === 21) other.done = true
  closeIfDone(game, hand, rules)
  return true
}

export function dealerShouldHit(cards: number[], rules: Rules) {
  const t = total(cards)
  return t.value < 17 || (t.value === 17 && t.soft && rules.hitSoft17)
}

/** The dealer plays (unless every hand is bust) and every hand is paid. */
export function finish(game: Game, rules: Rules) {
  const live = game.hands.some((h) => total(h.cards).value <= 21)
  const dealerBj = isBlackjack(game.dealer)
  const playerBj = game.hands.length === 1 && !game.hands[0].split && isBlackjack(game.hands[0].cards)
  if (live && !dealerBj && !playerBj) {
    while (dealerShouldHit(game.dealer, rules)) game.dealer.push(draw(game))
  }
  const dealerValue = total(game.dealer).value
  for (const hand of game.hands) {
    const value = total(hand.cards).value
    const natural = !hand.split && game.hands.length === 1 && isBlackjack(hand.cards)
    let paid = 0
    if (value > 21) hand.result = 'bust'
    else if (natural && !dealerBj) {
      hand.result = 'blackjack'
      paid = hand.bet + hand.bet * rules.payout
    } else if (dealerBj && !natural) hand.result = 'lose'
    else if (natural && dealerBj) {
      hand.result = 'push'
      paid = hand.bet
    } else if (dealerValue > 21 || value > dealerValue) {
      hand.result = 'win'
      paid = hand.bet * 2
    } else if (value === dealerValue) {
      hand.result = 'push'
      paid = hand.bet
    } else hand.result = 'lose'
    paid = Math.round(paid * 100) / 100
    hand.paid = paid
    hand.done = true
    game.bank = Math.round((game.bank + paid) * 100) / 100
    if (hand.result === 'win' || hand.result === 'blackjack') game.stats.won++
    else if (hand.result === 'push') game.stats.pushed++
    else game.stats.lost++
    if (hand.result === 'blackjack') game.stats.blackjacks++
  }
  if (game.bank > game.stats.best) game.stats.best = game.bank
  game.phase = 'done'
  game.active = 0
  // The next bet stays what it was, unless the bank cannot cover it.
  if (game.bet > game.bank) game.bet = Math.max(0, Math.floor(game.bank / MIN_BET) * MIN_BET)
}

/** What a round came to, in money, against what was staked. */
export function roundNet(game: Game): number {
  let net = 0
  for (const h of game.hands) net += h.paid - h.bet
  return Math.round(net * 100) / 100
}

export function readGame(value: any): Game | null {
  if (!value || typeof value !== 'object' || typeof value.shoe !== 'string' || !Array.isArray(value.hands)) return null
  if (typeof value.bank !== 'number' || !Array.isArray(value.dealer)) return null
  return value as Game
}
