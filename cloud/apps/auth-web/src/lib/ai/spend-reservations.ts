// In-flight AI spend, per account, so concurrent turns cannot each be
// admitted under an allowance the others are about to spend.
//
// The allowance (api-key.ts resolveAiAccess) compares what the ledger has
// recorded for the day and the month against it. A turn is metered when it ENDS, so
// while three turns run at once the ledger still says "nothing spent" and a
// fourth walks in under the same cap. This registry closes that window: a
// turn reserves an estimate the moment it is admitted, replaces the estimate
// with its priced running cost as its rounds complete, and releases it when
// it finishes. The admission gate counts `spent (ledger) + reserved (here)`.
//
// Scope: in-process memory, like turn-runner.ts — prod runs one auth-web
// instance, so every turn of an account lands in this map. A restart drops
// the reservations along with the turns they belonged to.

// What a turn reserves before it has spent anything. Deliberately a floor
// rather than a forecast: a typical scene-chat turn prices at a few cents,
// and reserving five means that under a $1 allowance at most 20 turns can be
// in flight before the gate refuses — comfortably more than the three
// concurrent turns the routes allow, while still stopping the cap from being
// overshot by a burst of turns admitted in the same second.
export const INITIAL_TURN_RESERVATION_MICROS = 50_000n;

type Reservation = {
  accountId: string;
  // `settled` of the account when this turn was admitted.
  baseline: bigint;
  micros: bigint;
  // What the turn has cost so far, without the floor.
  priced: bigint;
  surface: string | null;
};

const reservations = new Map<string, Reservation>();

// What the account's finished turns came to, for as long as another turn of
// it is running. A running turn checks itself against what the ledger said
// when it was let in; a sibling that ended since is in no reservation any
// more and not in that number either, so three turns let in together could
// each use up a whole allowance, one after the other.
const settled = new Map<string, bigint>();

/** Reserve spend for a turn that was just admitted. Idempotent per turn. */
export function reserveTurnSpend(
  accountId: string,
  turnId: string,
  micros: bigint = INITIAL_TURN_RESERVATION_MICROS,
  surface: string | null = null,
): void {
  reservations.set(turnId, {
    accountId,
    baseline: settled.get(accountId) ?? 0n,
    micros: micros < 0n ? 0n : micros,
    priced: 0n,
    surface,
  });
}

/**
 * Replace a turn's reservation with what it has actually cost so far. The
 * initial floor stays in force until the priced cost exceeds it — a turn that
 * has priced one cheap round is still going to spend more.
 */
export function updateTurnSpend(turnId: string, pricedMicros: bigint): void {
  const current = reservations.get(turnId);
  if (!current) {
    return;
  }
  current.priced = pricedMicros;
  const floor = INITIAL_TURN_RESERVATION_MICROS;
  current.micros = pricedMicros > floor ? pricedMicros : floor;
}

/**
 * The turn finished (however it finished) and is metered: its spend is the
 * ledger's now. Called after the metering, never before it, or a turn let in
 * between the two finds the money in neither place.
 */
export function releaseTurnSpend(turnId: string): void {
  const ended = reservations.get(turnId);
  if (!ended) {
    return;
  }
  reservations.delete(turnId);
  const { accountId } = ended;
  if ([...reservations.values()].some((other) => other.accountId === accountId)) {
    settled.set(accountId, (settled.get(accountId) ?? 0n) + ended.priced);
  } else {
    settled.delete(accountId);
  }
}

/** What the account's other turns that ended since this one began came to. */
export function settledSinceMicros(turnId: string): bigint {
  const own = reservations.get(turnId);
  return own ? (settled.get(own.accountId) ?? 0n) - own.baseline : 0n;
}

/** How many turns of the account are running on one surface. */
export function inFlightTurns(accountId: string, surface: string): number {
  let count = 0;
  for (const reservation of reservations.values()) {
    if (reservation.accountId === accountId && reservation.surface === surface) {
      count += 1;
    }
  }
  return count;
}

/**
 * Everything the account's unfinished turns have reserved, optionally
 * excluding one turn (the caller's own, when it prices its own rounds).
 */
export function inFlightSpendMicros(
  accountId: string,
  excludeTurnId?: string,
): bigint {
  let total = 0n;
  for (const [turnId, reservation] of reservations) {
    if (reservation.accountId !== accountId || turnId === excludeTurnId) {
      continue;
    }
    total += reservation.micros;
  }
  return total;
}

// Test hook.
export function resetSpendReservationsForTests(): void {
  reservations.clear();
  settled.clear();
}
