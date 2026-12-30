// One AI turn's money, from the door to the ledger, for every surface alike:
//
//   const admitted = await admitAiTurn(db, accountId, { surface });
//   if (!admitted.ok) return ... admitted.refusal
//   try {
//     ... run the model with admitted.turn.signal, turn.add(usage) a round,
//     ... turn.meter(...) what each run came to
//   } finally {
//     admitted.turn.finish();
//   }
//
// The turn is in the reservations (spend-reservations.ts) before the gate is
// asked, so that requests arriving together count each other; it is measured
// while it runs, whatever sub-turns it has; and it leaves the reservations
// only once what it used is in the ledger.
import { randomUUID } from "node:crypto";
import type { createDb } from "@frameos-cloud/db";
import {
  priceUsage,
  readBillingSettings,
  resolveModelPrice,
  splitProviderUsage,
} from "@frameos-cloud/ledger";
import { meterAiUsageInBackground, type MeterAiUsageInput } from "../billing";
import { logWarn } from "../log";
import { resolveAiAccess, type AiAccess, type AiCredentials, type AiRefusal } from "./api-key";
import type { ResponseUsage } from "./openai";
import {
  inFlightSpendMicros,
  inFlightTurns,
  INITIAL_TURN_RESERVATION_MICROS,
  releaseTurnSpend,
  reserveTurnSpend,
  settledSinceMicros,
  updateTurnSpend,
} from "./spend-reservations";

export interface AiTurn {
  /** What a round of the chat model used. True once the account's line is
   * crossed; `signal` is aborted then, with what the person is told. */
  add: (usage: ResponseUsage) => boolean;
  credentials: AiCredentials;
  /** The turn is over, however it ended. Callable twice. */
  finish: () => void;
  id: string;
  /** Record what a run used. `finish` waits for it, a caller may. */
  meter: (input: Omit<MeterAiUsageInput, "accountId" | "surface">) => Promise<void>;
  signal: AbortSignal;
}

export type AdmittedAiTurn = { ok: true; turn: AiTurn } | { ok: false; refusal: AiRefusal };

// Requests one account may have running at once on a surface that is not the
// scene chat (whose turn runner has the same number of its own). A round's
// cost is known when it ends, so this times one round is how far past its
// line an account can get.
export const maxRunningAiTurnsPerSurface = 3;

export async function admitAiTurn(
  db: ReturnType<typeof createDb>,
  accountId: string,
  options: {
    maxRunning?: number | undefined;
    needsSpeech?: boolean | undefined;
    surface: string;
  },
): Promise<AdmittedAiTurn> {
  const { maxRunning, needsSpeech, surface } = options;
  const id = randomUUID();
  if (maxRunning !== undefined && inFlightTurns(accountId, surface) >= maxRunning) {
    return {
      ok: false,
      refusal: {
        detail: `At most ${maxRunning} AI requests can run at once. Wait for one to finish.`,
        reason: "too_many_turns",
      },
    };
  }
  // First the reservation, then the gate, with nothing awaited between: a
  // request that arrives while this one waits for the database sees it.
  reserveTurnSpend(accountId, id, INITIAL_TURN_RESERVATION_MICROS, surface);
  let admitted: Extract<AiAccess, { ok: true }>;
  let priced: { marginBasisPoints: number; price: Awaited<ReturnType<typeof resolveModelPrice>> } | null = null;
  try {
    const access = await resolveAiAccess(db, accountId, {
      inFlightMicros: inFlightSpendMicros(accountId, id),
      needsSpeech,
      surface,
    });
    if (!access.ok) {
      releaseTurnSpend(id);
      return access;
    }
    admitted = access;
    if (access.budget && access.credentials.source !== "account") {
      // Priced the way metering will price it, from the same price row and
      // the same margin, so the number a turn is stopped on is the number the
      // record will say.
      priced = {
        marginBasisPoints: (await readBillingSettings(db)).marginBasisPoints,
        price: await resolveModelPrice(db, access.credentials.model),
      };
    }
  } catch (error) {
    releaseTurnSpend(id);
    throw error;
  }
  const { budget, credentials } = admitted;
  if (credentials.source === "account" && !(needsSpeech && credentials.openai?.source !== "account")) {
    // Their own key all through: nothing of ours is spent.
    releaseTurnSpend(id);
  }
  const controller = new AbortController();
  const metering: Promise<void>[] = [];
  let soFarMicros = 0n;
  let finished = false;
  return {
    ok: true,
    turn: {
      add(usage) {
        if (!budget || !priced) {
          return false;
        }
        soFarMicros += priceUsage({
          billable: true,
          marginBasisPoints: priced.marginBasisPoints,
          price: priced.price,
          usage: splitProviderUsage(usage),
        }).priceMicros;
        updateTurnSpend(id, soFarMicros);
        // The account's other turns count against the line too: those still
        // running, and those that ended since this one was let in.
        const othersMicros = inFlightSpendMicros(accountId, id) + settledSinceMicros(id);
        if (budget.spentMicros + othersMicros + soFarMicros < budget.capMicros + budget.overdraftMicros) {
          return false;
        }
        if (!controller.signal.aborted) {
          logWarn("ai.turn_over_budget", {
            accountId,
            othersMicros: othersMicros.toString(),
            soFarMicros: soFarMicros.toString(),
            spentMicros: budget.spentMicros.toString(),
            surface,
            turnId: id,
          });
          controller.abort(new Error(`This reply was stopped: ${budget.detail}`));
        }
        return true;
      },
      credentials,
      finish() {
        if (finished) {
          return;
        }
        finished = true;
        if (metering.length === 0) {
          releaseTurnSpend(id);
          return;
        }
        void Promise.all(metering).finally(() => releaseTurnSpend(id));
      },
      id,
      meter(input) {
        const written = meterAiUsageInBackground({ ...input, accountId, surface });
        metering.push(written);
        return written;
      },
      signal: controller.signal,
    },
  };
}
