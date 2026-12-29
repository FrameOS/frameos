import { eq } from "drizzle-orm";
import { accounts, type createDb } from "@frameos-cloud/db";
import {
  aiCreditState,
  formatMicros,
  unpaidAiMicros,
  type AiCreditState,
  type BillingSettings,
} from "@frameos-cloud/ledger";
import { latestProviderSubscription, postsToLedger } from "../billing-provider";
import { stripeSetup } from "../stripe";

// What an account may use past the free allowance (cloud/docs/billing.md "AI
// credit"): the balance it paid in advance, and then, if it turned that on, AI
// on credit within the day's and the month's limit, charged when its plan
// renews. The gate (api-key.ts) and the usage page read the same answer.

type Env = Record<string, string | undefined>;

export interface PaidAi {
  /** What a turn may cost now: the balance, and the credit still open. */
  availableMicros: bigint;
  creditLeftMicros: bigint;
  creditOn: boolean;
  dailyCapMicros: bigint;
  monthlyCapMicros: bigint;
  /** Paid AI use is offered to this account here. */
  offered: boolean;
  plan: "active" | "none" | "past_due";
  renewsAt: Date | null;
  state: AiCreditState;
  /** An invoice for AI use nobody has paid stops new credit. */
  unpaidInvoice: boolean;
}

function flag(value: string | undefined): boolean {
  return /^(1|true|yes)$/i.test((value ?? "").trim());
}

/**
 * Whether paid AI use is on sale. Superadmins first; everybody once
 * AI_CREDIT_OPEN is set, which waits for the terms that describe it.
 */
export function aiCreditOpenTo(superadmin: boolean, env: Env = process.env): boolean {
  return superadmin || flag(env.AI_CREDIT_OPEN);
}

export async function readPaidAi(
  db: ReturnType<typeof createDb>,
  accountId: string,
  settings: BillingSettings,
  options: { env?: Env | undefined; now?: Date | undefined } = {},
): Promise<PaidAi> {
  const env = options.env ?? process.env;
  const { config } = stripeSetup(env);
  const [[account], state, subscription, unpaid] = await Promise.all([
    db
      .select({
        disabledAt: accounts.aiCreditDisabledAt,
        enabledAt: accounts.aiCreditEnabledAt,
        isSuperadmin: accounts.isSuperadmin,
      })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .limit(1),
    aiCreditState(db, accountId, options.now),
    config ? latestProviderSubscription(db, config.mode, accountId) : undefined,
    unpaidAiMicros(db, accountId),
  ]);
  // Charged only where a charge reaches the books: in shadow metering, or on
  // payments that do not post, a balance would never go down.
  const works = config !== null && postsToLedger(config.mode, env) && settings.meteringMode === "live";
  const status = subscription?.status;
  const plan =
    status === "active" || status === "trialing" || status === "scheduled_cancel"
      ? "active"
      : status === "past_due" || status === "unpaid"
        ? "past_due"
        : "none";
  const offered = works && account !== undefined && aiCreditOpenTo(account.isSuperadmin, env);
  const creditOn = Boolean(account?.enabledAt) && !account?.disabledAt;
  const left = (cap: bigint, used: bigint) => (cap > used ? cap - used : 0n);
  const day = left(settings.dailyCapMicros, state.owedTodayMicros);
  const month = left(settings.monthlyCapMicros, state.owedMicros);
  const creditLeftMicros =
    offered && creditOn && plan === "active" && unpaid === 0n ? (day < month ? day : month) : 0n;
  return {
    availableMicros: works ? state.balanceMicros + creditLeftMicros : 0n,
    creditLeftMicros,
    creditOn,
    dailyCapMicros: settings.dailyCapMicros,
    monthlyCapMicros: settings.monthlyCapMicros,
    offered,
    plan,
    renewsAt: plan === "none" ? null : (subscription?.currentPeriodEnd ?? null),
    state,
    unpaidInvoice: unpaid > 0n,
  };
}

const dollars = (micros: bigint) => `$${Number(formatMicros(micros)).toFixed(2)}`;

/** The limit of the credit that stops the next turn, when one does. */
export function reachedCreditLimit(paid: PaidAi, neededMicros: bigint): "day" | "month" | null {
  if (!paid.offered || !paid.creditOn || paid.plan !== "active" || paid.unpaidInvoice) {
    return null;
  }
  if (paid.state.owedMicros + neededMicros > paid.monthlyCapMicros) {
    return "month";
  }
  return paid.state.owedTodayMicros + neededMicros > paid.dailyCapMicros ? "day" : null;
}

/** What to do to go on, for an account past its free allowance. */
export function paidAiAdvice(paid: PaidAi, neededMicros: bigint): string {
  if (!paid.offered) {
    return "";
  }
  if (paid.unpaidInvoice) {
    return "An invoice for AI use is unpaid. Pay it under Account → AI usage to go on.";
  }
  if (paid.plan === "past_due") {
    return "The last payment for your plan failed. Update your card under Account → AI usage to go on.";
  }
  if (paid.plan === "none") {
    return "To go on now, take a paid plan and turn on AI credit under Account → AI usage.";
  }
  if (!paid.creditOn) {
    return "To go on now, turn on AI credit or add to your balance under Account → AI usage.";
  }
  return reachedCreditLimit(paid, neededMicros) === "month"
    ? `This account has used its ${dollars(paid.monthlyCapMicros)} of AI credit. It is charged when your plan renews. To go on now, add to your balance under Account → AI usage.`
    : `This account has used its ${dollars(paid.dailyCapMicros)} of AI credit for today. More opens at midnight UTC. To go on now, add to your balance under Account → AI usage.`;
}
