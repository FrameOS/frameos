// Which key and which model an AI request runs on, and whether it may run.
//
// The account's own keys (Settings, Service keys, "AI chat": one for OpenAI,
// one for Anthropic) always win. Without one, the deployment's chat keys can
// stand in, for the accounts the operator opted in, because a shared key is
// a shared bill:
//
//   FRAMEOS_AI_SHARED_KEY_ACCESS = none (default) | superadmin | verified | all
//   FRAMEOS_AI_CHAT_OPENAI_API_KEY, FRAMEOS_AI_CHAT_ANTHROPIC_API_KEY
//
// "verified" covers superadmins too (they can verify themselves). They are
// keys of their own and nothing falls back between them and OPENAI_API_KEY,
// which pays for the store's moderation and classification and for scene
// conversion: a chat budget that ran out must not stop publishing, nor the
// other way round.
import { eq } from "drizzle-orm";
import {
  baseModelName,
  readBillingSettings,
  sharedAiSpend,
  surfaceIsAbsorbed,
  utcDayWindow,
  utcMonthWindow,
  type BillingSettings,
  type SharedAiSpend,
} from "@frameos-cloud/ledger";
import { accounts, type createDb } from "@frameos-cloud/db";
import {
  AI_CHAT_MODELS,
  aiChatModelLabel,
  aiProviderOf,
  DEFAULT_AI_CHAT_MODEL,
  DEFAULT_AI_CHAT_MODELS,
  type AiProvider,
} from "../../../../../../frontend/src/utils/aiChatModels";
import { storedAccountSettings } from "../account-settings";
import { configuredChatModel, resolveReasoningEffort } from "./openai";
import { paidAiAdvice, reachedCreditLimit, readPaidAi, type PaidAi } from "./paid-credit";
import { INITIAL_TURN_RESERVATION_MICROS } from "./spend-reservations";

type Env = Record<string, string | undefined>;
// "shared" is the free allowance on the operator's keys, "platform" the same
// keys past it, paid for by the account (paid-credit.ts).
export type AiKeySource = "account" | "platform" | "shared";

export type AiCredentials = {
  apiKey: string;
  model: string;
  // What transcribes speech and answers the voice chat's closed questions:
  // OpenAI's whatever the chat runs on, so with a key and a payer of its own.
  // null when the account has none to use.
  openai: { apiKey: string; source: AiKeySource } | null;
  reasoningEffort: string;
  source: AiKeySource;
};

export type AiAllowanceWindow = "day" | "month";

// Why a turn was refused. Different situations that used to collapse into one
// null, and telling a user who switched AI off that they should go set an API
// key is exactly the dead end the switch exists to avoid
// (cloud/docs/accounting-todo.md §5.1).
export type AiRefusal =
  // The account turned AI off. Nothing is wrong; they asked for this.
  | { detail: string; reason: "ai_disabled" }
  // The free allowance on the operator's keys is used up for the day or the
  // month (UTC), in all or, with `model`, on that one model. It is a limit on
  // money the account does not owe, and the copy must not pretend otherwise
  // (§9.3). "credit" is a limit of the paid use after it.
  | {
      allowance: "credit" | "shared";
      capMicros: string;
      detail: string;
      model: string | null;
      reason: "daily_cap_reached" | "monthly_cap_reached";
      resetAt: string;
      spentMicros: string;
    }
  // No key available to this account at all.
  | { detail: string; reason: "missing_api_key" }
  // As many as may are running already (turn-spend.ts).
  | { detail: string; reason: "too_many_turns" };

// The line the turn is nearest to, as it stood when the turn was let through,
// for the runner to keep checking against while the turn runs. Absent when
// none applies (their own key, an absorbed surface, no cap set).
export type AiSpendBudget = {
  capMicros: bigint;
  // What a turn stopped at the line is told.
  detail: string;
  model: string | null;
  overdraftMicros: bigint;
  // What the ledger has recorded in that line's window. Does NOT include the
  // account's other unfinished turns: the runner reads those from the
  // reservation registry as it goes (spend-reservations.ts), because they
  // move.
  spentMicros: bigint;
  window: AiAllowanceWindow;
};

export type AiAccess =
  | { budget?: AiSpendBudget; credentials: AiCredentials; ok: true }
  | { ok: false; refusal: AiRefusal };

type SharedAccess = "none" | "superadmin" | "verified" | "all";

export function sharedKeyAccess(env: Env = process.env): SharedAccess {
  const raw = (env.FRAMEOS_AI_SHARED_KEY_ACCESS ?? "none").trim().toLowerCase();
  return raw === "superadmin" || raw === "verified" || raw === "all" ? raw : "none";
}

/** The operator's chat keys, by provider. */
export function sharedChatKeys(env: Env = process.env): Partial<Record<AiProvider, string>> {
  const openai = env.FRAMEOS_AI_CHAT_OPENAI_API_KEY?.trim();
  const anthropic = env.FRAMEOS_AI_CHAT_ANTHROPIC_API_KEY?.trim();
  return { ...(anthropic ? { anthropic } : {}), ...(openai ? { openai } : {}) };
}

// The models a turn on a shared key may run on. The chat model is the
// account's to choose, but on a shared key it is our bill: a model nobody
// priced meters at the conservative fallback while the provider charges what
// it likes, so the allowance stops guarding anything. The catalog says which
// are offered; an operator adds more with FRAMEOS_AI_SHARED_KEY_MODELS
// (comma-separated) or by making one the default.
export function sharedKeyChatModels(
  env: Env = process.env,
  operatorDefault: string | null = null,
): ReadonlySet<string> {
  const extra = (env.FRAMEOS_AI_SHARED_KEY_MODELS ?? "")
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  return new Set([
    ...AI_CHAT_MODELS.filter((model) => model.shared).map((model) => model.id),
    ...(operatorDefault ? [operatorDefault] : []),
    ...extra,
  ]);
}

export function sharedKeyAllowedFor(
  account: { isSuperadmin: boolean; verifiedPublisherAt: Date | null },
  access: SharedAccess,
): boolean {
  switch (access) {
    case "all":
      return true;
    case "verified":
      return account.isSuperadmin || account.verifiedPublisherAt !== null;
    case "superadmin":
      return account.isSuperadmin;
    default:
      return false;
  }
}

/**
 * The one door every AI surface goes through, and therefore the one place
 * the AI switch and the allowance can be enforced without relying on nobody
 * forgetting them at a call site added next month.
 *
 * Order matters: the switch first (an account that opted out must not have
 * its spend queried, let alone be told about a cap), then the key, then the
 * allowance, which only binds when a key is OURS: a turn on the customer's
 * own key costs us nothing and capping it would be gratuitous. Past the
 * allowance the same keys go on for an account that pays (paid-credit.ts).
 */
export async function resolveAiAccess(
  db: ReturnType<typeof createDb>,
  accountId: string,
  options: {
    env?: Env | undefined;
    // The surface hears speech, so it needs OpenAI's key beside the chat's.
    needsSpeech?: boolean | undefined;
    // The product surface, so an absorbed one (the legacy scene converter,
    // which we pay for on purpose) is never turned into a 402 by a cap.
    surface?: string | null | undefined;
    // What the account's OTHER turns have reserved but not yet metered
    // (spend-reservations.ts inFlightSpendMicros). The ledger only learns a
    // turn's cost when it ends, so without this three turns started at once
    // are all admitted under a cap the first one alone may exhaust.
    inFlightMicros?: bigint | undefined;
  } = {},
): Promise<AiAccess> {
  const env = options.env ?? process.env;
  const [account] = await db
    .select({ aiDisabledAt: accounts.aiDisabledAt })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);
  if (account?.aiDisabledAt) {
    return {
      ok: false,
      refusal: {
        detail:
          "AI features are switched off for this account. Turn them back on under Account → AI usage.",
        reason: "ai_disabled",
      },
    };
  }

  const settings = await readBillingSettings(db, env);
  const credentials = await resolveAiCredentials(db, accountId, env, settings);
  const now = new Date();
  const inFlight = options.inFlightMicros ?? 0n;
  if (!credentials || (options.needsSpeech && !credentials.openai)) {
    // No key of theirs and no free allowance here. The operator's keys still
    // work for an account that pays for them.
    if (!surfaceIsAbsorbed(options.surface)) {
      const paid = await readPaidAi(db, accountId, settings, { env, now });
      const ours = paid.offered || paid.availableMicros > 0n
        ? await resolveAiCredentials(db, accountId, env, settings, true)
        : null;
      if (ours && (!options.needsSpeech || ours.openai)) {
        return (
          paidAccess(ours, paid, inFlight, settings) ?? {
            ok: false,
            refusal: creditRefusal(paid, inFlight, now, "The AI chat needs an API key of your own, or a paid plan."),
          }
        );
      }
    }
    return {
      ok: false,
      refusal: {
        detail: credentials
          ? "Voice chat needs an OpenAI API key to hear speech, whichever model answers"
          : "No API key for the AI chat is set",
        reason: "missing_api_key",
      },
    };
  }
  const chatIsShared = credentials.source === "shared";
  const speechIsShared = Boolean(options.needsSpeech) && credentials.openai?.source === "shared";
  // Their key, their bill: no cap, and no query to run.
  if ((!chatIsShared && !speechIsShared) || surfaceIsAbsorbed(options.surface)) {
    return { credentials, ok: true };
  }

  const lines = allowanceLines(
    settings,
    await sharedAiSpend(db, accountId, credentials.model, now),
    chatIsShared ? credentials.model : null,
  );
  // Refused AT the cap, counting what is reserved in flight as spent. A turn's
  // cost is unknown until it ends, so a turn let through here can still cross
  // the line; the shared overdraft is how far past it the runner lets that
  // turn go before stopping it mid-flight, and the tolerance the nightly check
  // allows (§9.2 item 3).
  // allowanceLines puts the account's lines and the month first, so a person
  // is told the reason that lasts, not one that is gone at midnight.
  const reached = lines.find((line) => line.spentMicros + inFlight >= line.capMicros);
  const short = lines.some(
    (line) => line.spentMicros + inFlight + INITIAL_TURN_RESERVATION_MICROS > line.capMicros,
  );
  // Less than a turn left of the allowance: an account that pays goes on
  // there, rather than have a turn stopped in the middle.
  const paid = short ? await readPaidAi(db, accountId, settings, { env, now }) : null;
  const goesOn = paid ? paidAccess(credentials, paid, inFlight, settings) : null;
  if (goesOn) {
    return goesOn;
  }
  if (reached && paid?.offered && reachedCreditLimit(paid, inFlight + INITIAL_TURN_RESERVATION_MICROS)) {
    return { ok: false, refusal: creditRefusal(paid, inFlight, now, "") };
  }
  if (reached) {
    const advice = paid ? paidAiAdvice(paid, inFlight + INITIAL_TURN_RESERVATION_MICROS) : "";
    return {
      ok: false,
      refusal: {
        allowance: "shared",
        capMicros: reached.capMicros.toString(),
        detail: [allowanceDetail(reached), advice].filter(Boolean).join(" "),
        model: reached.model,
        reason: reached.window === "month" ? "monthly_cap_reached" : "daily_cap_reached",
        resetAt: (reached.window === "month" ? utcMonthWindow(now) : utcDayWindow(now)).until.toISOString(),
        spentMicros: (reached.spentMicros + inFlight).toString(),
      },
    };
  }
  const [first, ...rest] = lines;
  if (!first) {
    return { credentials, ok: true };
  }
  const left = (line: AllowanceLine) => line.capMicros - line.spentMicros;
  const nearest = rest.reduce((best, line) => (left(line) < left(best) ? line : best), first);
  return {
    budget: {
      ...nearest,
      detail: allowanceDetail(nearest),
      overdraftMicros: settings.sharedKeyOverdraftMicros,
    },
    credentials,
    ok: true,
  };
}

/** The operator's keys, paid for by the account, when it can pay for a turn. */
function paidAccess(
  credentials: AiCredentials,
  paid: PaidAi,
  inFlightMicros: bigint,
  settings: BillingSettings,
): AiAccess | null {
  if (paid.availableMicros < inFlightMicros + INITIAL_TURN_RESERVATION_MICROS) {
    return null;
  }
  const bill = (source: AiKeySource): AiKeySource => (source === "account" ? source : "platform");
  return {
    budget: {
      capMicros: paid.availableMicros,
      detail: [
        paid.creditLeftMicros > 0n ? "" : "The AI balance of this account is used up.",
        paidAiAdvice(paid, paid.creditLeftMicros + 1n),
      ]
        .filter(Boolean)
        .join(" "),
      model: null,
      // On a balance alone nothing past it can be charged, so nothing past it
      // is allowed for: a round that was running ends the turn.
      overdraftMicros: paid.creditLeftMicros > 0n ? settings.sharedKeyOverdraftMicros : 0n,
      spentMicros: 0n,
      window: "day",
    },
    credentials: {
      ...credentials,
      openai: credentials.openai && { ...credentials.openai, source: bill(credentials.openai.source) },
      source: bill(credentials.source),
    },
    ok: true,
  };
}

/** An account whose next turn would be a paid one, and which cannot have it. */
function creditRefusal(paid: PaidAi, inFlightMicros: bigint, now: Date, lead: string): AiRefusal {
  const needed = inFlightMicros + INITIAL_TURN_RESERVATION_MICROS;
  const month = reachedCreditLimit(paid, needed) !== "day";
  return {
    allowance: "credit",
    capMicros: (month ? paid.monthlyCapMicros : paid.dailyCapMicros).toString(),
    detail: [lead, paidAiAdvice(paid, needed)].filter(Boolean).join(" "),
    model: null,
    reason: month ? "monthly_cap_reached" : "daily_cap_reached",
    resetAt: ((month ? paid.renewsAt : null) ?? (month ? utcMonthWindow(now) : utcDayWindow(now)).until).toISOString(),
    spentMicros: (month ? paid.state.owedMicros : paid.state.owedTodayMicros).toString(),
  };
}

type AllowanceLine = Omit<AiSpendBudget, "detail" | "overdraftMicros">;

/** The limits a turn on a shared key answers to, the ones switched off (0)
 * left out: the account's month and day, then the model's own. */
export function allowanceLines(
  settings: Pick<
    BillingSettings,
    "sharedKeyDailyCapMicros" | "sharedKeyModelCaps" | "sharedKeyMonthlyCapMicros"
  >,
  spend: SharedAiSpend,
  model: string | null,
): AllowanceLine[] {
  const own = model ? settings.sharedKeyModelCaps[baseModelName(model)] : undefined;
  const lines: AllowanceLine[] = [
    { capMicros: settings.sharedKeyMonthlyCapMicros, model: null, spentMicros: spend.monthMicros, window: "month" },
    { capMicros: settings.sharedKeyDailyCapMicros, model: null, spentMicros: spend.dayMicros, window: "day" },
    { capMicros: own?.monthlyCapMicros ?? 0n, model, spentMicros: spend.modelMonthMicros, window: "month" },
    { capMicros: own?.dailyCapMicros ?? 0n, model, spentMicros: spend.modelDayMicros, window: "day" },
  ];
  return lines.filter((line) => line.capMicros > 0n);
}

/** The sentence a refused or stopped turn carries. Nobody here is over budget
 * on anything they owe: the allowance is ours, and the message says so. */
export function allowanceDetail({ model, window }: { model: string | null; window: AiAllowanceWindow }): string {
  const when =
    window === "month" ? "It resets on the first of the month, UTC." : "It resets at midnight UTC.";
  return (
    `This account has used up ${window === "month" ? "this month's" : "today's"} free AI allowance` +
    `${model ? ` for ${aiChatModelLabel(model)}` : ""}. Nothing is billed for it. ${when} ` +
    (model
      ? "Another chat model, or your own API key, works now."
      : "Your own API key works without this limit.")
  );
}

/** What the account's pages show: the allowance its next turn answers to. On
 * a shared key that is the free one, a day's and a month's; otherwise the
 * billable daily cap, which has no month. */
export function accountCapView(
  credentials: Pick<AiCredentials, "source"> | null | undefined,
  settings: BillingSettings,
): { allowance: "billable" | "shared"; dailyCapMicros: bigint; monthlyCapMicros: bigint } {
  return credentials?.source === "shared"
    ? {
        allowance: "shared",
        dailyCapMicros: settings.sharedKeyDailyCapMicros,
        monthlyCapMicros: settings.sharedKeyMonthlyCapMicros,
      }
    : { allowance: "billable", dailyCapMicros: settings.dailyCapMicros, monthlyCapMicros: 0n };
}

export async function resolveAiCredentials(
  db: ReturnType<typeof createDb>,
  accountId: string,
  env: Env = process.env,
  billing?: Pick<BillingSettings, "aiDefaultChatModel"> | undefined,
  // The operator's keys whoever asks, for a turn the account pays for.
  paid = false,
): Promise<AiCredentials | null> {
  // Opened, not masked: this is one of the two readers that get the sealed
  // secrets back as bytes (account-settings.ts): the key goes to the provider.
  const raw = (await storedAccountSettings(db, accountId, { reveal: true }))
    .openAI;
  const settings =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const own: Partial<Record<AiProvider, string>> = {};
  for (const [provider, value] of [
    ["openai", settings.backendApiKey],
    ["anthropic", settings.anthropicBackendApiKey],
  ] as const) {
    if (typeof value === "string" && value.trim()) {
      own[provider] = value.trim();
    }
  }
  const shared = paid ? sharedChatKeys(env) : await sharedKeysFor(db, accountId, env);
  const { aiDefaultChatModel } = billing ?? (await readBillingSettings(db, env));
  const chat = pickChat(configuredChatModel(settings), own, shared, aiDefaultChatModel, env);
  if (!chat) {
    return null;
  }
  return {
    ...chat,
    openai: own.openai
      ? { apiKey: own.openai, source: "account" }
      : shared.openai
        ? { apiKey: shared.openai, source: "shared" }
        : null,
    reasoningEffort: resolveReasoningEffort(settings),
  };
}

async function sharedKeysFor(
  db: ReturnType<typeof createDb>,
  accountId: string,
  env: Env,
): Promise<Partial<Record<AiProvider, string>>> {
  const keys = sharedChatKeys(env);
  const access = sharedKeyAccess(env);
  if (access === "none" || Object.keys(keys).length === 0) {
    return {};
  }
  const [account] = await db
    .select({
      isSuperadmin: accounts.isSuperadmin,
      verifiedPublisherAt: accounts.verifiedPublisherAt,
    })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);
  return account && sharedKeyAllowedFor(account, access) ? keys : {};
}

// The model the account picked, where there is a key for it. A pick nothing
// here can run (a model off the shared list, a provider with no key) falls
// back to a default rather than refusing: the setting is still right for the
// account's own key, once it has one. The account's own keys come first.
export function pickChat(
  configured: string | null,
  own: Partial<Record<AiProvider, string>>,
  shared: Partial<Record<AiProvider, string>>,
  operatorDefault: string | null,
  env: Env = process.env,
): Pick<AiCredentials, "apiKey" | "model" | "source"> | null {
  if (configured) {
    const provider = aiProviderOf(configured);
    if (own[provider]) {
      return { apiKey: own[provider], model: configured, source: "account" };
    }
    if (shared[provider] && sharedKeyChatModels(env, operatorDefault).has(configured)) {
      return { apiKey: shared[provider], model: configured, source: "shared" };
    }
  }
  const preferred = operatorDefault ?? DEFAULT_AI_CHAT_MODEL;
  const first = aiProviderOf(preferred);
  const order: AiProvider[] = first === "openai" ? ["openai", "anthropic"] : ["anthropic", "openai"];
  for (const [keys, source] of [
    [own, "account"],
    [shared, "shared"],
  ] as const) {
    for (const provider of order) {
      const apiKey = keys[provider];
      if (apiKey) {
        return { apiKey, model: provider === first ? preferred : DEFAULT_AI_CHAT_MODELS[provider], source };
      }
    }
  }
  return null;
}
