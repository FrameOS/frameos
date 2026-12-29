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

type Env = Record<string, string | undefined>;
export type AiKeySource = "account" | "shared";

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
  // (§9.3).
  | {
      allowance: "shared";
      capMicros: string;
      detail: string;
      model: string | null;
      reason: "daily_cap_reached" | "monthly_cap_reached";
      resetAt: string;
      spentMicros: string;
    }
  // No key available to this account at all.
  | { detail: string; reason: "missing_api_key" };

// The line the turn is nearest to, as it stood when the turn was let through,
// for the runner to keep checking against while the turn runs. Absent when
// none applies (their own key, an absorbed surface, no cap set).
export type AiSpendBudget = {
  capMicros: bigint;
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
 * own key costs us nothing and capping it would be gratuitous.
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
  if (!credentials || (options.needsSpeech && !credentials.openai)) {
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

  const now = new Date();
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
  const inFlight = options.inFlightMicros ?? 0n;
  // allowanceLines puts the account's lines and the month first, so a person
  // is told the reason that lasts, not one that is gone at midnight.
  const reached = lines.find((line) => line.spentMicros + inFlight >= line.capMicros);
  if (reached) {
    return {
      ok: false,
      refusal: {
        allowance: "shared",
        capMicros: reached.capMicros.toString(),
        detail: allowanceDetail(reached),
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
    budget: { ...nearest, overdraftMicros: settings.sharedKeyOverdraftMicros },
    credentials,
    ok: true,
  };
}

type AllowanceLine = Omit<AiSpendBudget, "overdraftMicros">;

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
  const shared = await sharedKeysFor(db, accountId, env);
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
