import { inArray } from "drizzle-orm";
import { billingSettings } from "@frameos-cloud/db";
import { LedgerError, type LedgerExecutor } from "./types";

// The knobs that change what metering does: the margin over provider cost,
// the daily cap on billable usage, the free allowance on the operator's
// shared keys (a day's, a month's, and either per model), how far a turn may
// overrun them, the model a chat runs on by default, and whether metering
// posts to the ledger at all. Rows in `billing_settings`, editable by a superadmin at
// /admin/billing, with a code-level default for every key so a database that
// has never been seeded still boots with sane numbers.
//
// Every value read here is snapshotted into the thing it decided — the
// margin into the usage record's `pricing`, the mode into `metering_mode` —
// so changing a setting never rewrites the meaning of what it already
// produced.

export const billingSettingKeys = {
  aiDefaultChatModel: "ai_default_chat_model",
  aiMarginPercent: "ai_margin_percent",
  aiMeteringMode: "ai_metering_mode",
  paygDailyCapMicros: "payg_daily_cap_micros",
  paygMonthlyCapMicros: "payg_monthly_cap_micros",
  paygOverdraftMicros: "payg_overdraft_micros",
  sharedKeyDailyCapMicros: "shared_key_daily_cap_micros",
  sharedKeyModelCaps: "shared_key_model_caps",
  sharedKeyMonthlyCapMicros: "shared_key_monthly_cap_micros",
  sharedKeyOverdraftMicros: "shared_key_overdraft_micros",
} as const;

export type BillingSettingKey =
  (typeof billingSettingKeys)[keyof typeof billingSettingKeys];

// 'shadow': measure and price every turn, post nothing. 'live': post.
// Phase 2 ships in shadow; Phase 3 flips it once a week of records has been
// checked against the provider's own invoice.
export type MeteringMode = "live" | "shadow";

// One model's own share of the free allowance, inside the account's. 0 is no
// limit of its own: the account's day and month still hold.
export interface ModelAllowance {
  dailyCapMicros: bigint;
  monthlyCapMicros: bigint;
}

export interface BillingSettings {
  // The model an account that picked none chats with. null: the code's own
  // default. Only the name is kept here; auth-web's catalog says which names
  // it knows (frontend/src/utils/aiChatModels.ts).
  aiDefaultChatModel: string | null;
  // How much AI one paying account may use on credit (ai-credit.ts): in a UTC
  // day, and in all until it is paid for. The same for every plan; a balance
  // paid in advance is used first and counts towards neither.
  dailyCapMicros: bigint;
  monthlyCapMicros: bigint;
  // What a turn is priced at over its provider cost: one number for every
  // account and plan, and what the free allowance is counted at.
  marginBasisPoints: number;
  meteringMode: MeteringMode;
  overdraftMicros: bigint;
  // The free allowance: what one account may use of the operator's SHARED
  // keys in a UTC day and in a UTC calendar month (§5.3, §9.3). That usage is
  // our money, not theirs, so it has numbers of its own and never falls back
  // to the billable cap above. 0 switches a line off.
  sharedKeyDailyCapMicros: bigint;
  sharedKeyMonthlyCapMicros: bigint;
  // Either line again for one model, by its base name.
  sharedKeyModelCaps: Record<string, ModelAllowance>;
  // How far past the free allowance a turn already running may go. Its own
  // number: the billable overdraft is dollars, several times a free day.
  sharedKeyOverdraftMicros: bigint;
}

export const defaultBillingSettings: BillingSettings = {
  aiDefaultChatModel: null,
  dailyCapMicros: 10_000_000n,
  marginBasisPoints: 5_000,
  meteringMode: "shadow",
  monthlyCapMicros: 100_000_000n,
  overdraftMicros: 1_000_000n,
  sharedKeyDailyCapMicros: 1_000_000n,
  sharedKeyModelCaps: {},
  sharedKeyMonthlyCapMicros: 5_000_000n,
  sharedKeyOverdraftMicros: 250_000n,
};

export async function readBillingSettings(
  db: LedgerExecutor,
  env: Record<string, string | undefined> = process.env,
): Promise<BillingSettings> {
  const rows = await db
    .select()
    .from(billingSettings)
    .where(inArray(billingSettings.key, Object.values(billingSettingKeys)));
  const values = new Map(rows.map((row) => [row.key, row.value]));

  const dailyCapMicros =
    microsFrom(values.get(billingSettingKeys.paygDailyCapMicros)) ??
    microsFrom(env.FRAMEOS_CLOUD_AI_DAILY_CAP_MICROS) ??
    defaultBillingSettings.dailyCapMicros;
  return {
    aiDefaultChatModel:
      modelNameFrom(values.get(billingSettingKeys.aiDefaultChatModel)) ??
      defaultBillingSettings.aiDefaultChatModel,
    dailyCapMicros,
    marginBasisPoints:
      marginBasisPointsFrom(values.get(billingSettingKeys.aiMarginPercent)) ??
      // Bootstrap for a deployment whose settings row has not been written
      // yet; the row wins once it exists.
      marginBasisPointsFrom(env.FRAMEOS_CLOUD_AI_MARGIN_PERCENT) ??
      defaultBillingSettings.marginBasisPoints,
    meteringMode:
      meteringModeFrom(values.get(billingSettingKeys.aiMeteringMode)) ??
      meteringModeFrom(env.FRAMEOS_CLOUD_AI_METERING_MODE) ??
      defaultBillingSettings.meteringMode,
    monthlyCapMicros:
      microsFrom(values.get(billingSettingKeys.paygMonthlyCapMicros)) ??
      defaultBillingSettings.monthlyCapMicros,
    overdraftMicros:
      microsFrom(values.get(billingSettingKeys.paygOverdraftMicros)) ??
      defaultBillingSettings.overdraftMicros,
    sharedKeyDailyCapMicros:
      microsFrom(values.get(billingSettingKeys.sharedKeyDailyCapMicros)) ??
      microsFrom(env.FRAMEOS_CLOUD_AI_SHARED_KEY_DAILY_CAP_MICROS) ??
      defaultBillingSettings.sharedKeyDailyCapMicros,
    sharedKeyModelCaps:
      modelCapsFrom(values.get(billingSettingKeys.sharedKeyModelCaps)) ??
      defaultBillingSettings.sharedKeyModelCaps,
    sharedKeyMonthlyCapMicros:
      microsFrom(values.get(billingSettingKeys.sharedKeyMonthlyCapMicros)) ??
      microsFrom(env.FRAMEOS_CLOUD_AI_SHARED_KEY_MONTHLY_CAP_MICROS) ??
      defaultBillingSettings.sharedKeyMonthlyCapMicros,
    sharedKeyOverdraftMicros:
      microsFrom(values.get(billingSettingKeys.sharedKeyOverdraftMicros)) ??
      defaultBillingSettings.sharedKeyOverdraftMicros,
  };
}

export async function writeBillingSetting(
  db: LedgerExecutor,
  key: BillingSettingKey,
  value: unknown,
  updatedBy?: string | null | undefined,
): Promise<void> {
  // Validated on the way in, not on the way out: a typo'd setting must fail
  // where a human can see it, not silently fall back to the default on every
  // read for the next month.
  validateSetting(key, value);
  await db
    .insert(billingSettings)
    .values({ key, updatedBy: updatedBy ?? null, value })
    .onConflictDoUpdate({
      set: { updatedAt: new Date(), updatedBy: updatedBy ?? null, value },
      target: billingSettings.key,
    });
}

// The rows as stored, for the admin page: an audited setting is worth
// showing with who last touched it and when.
export async function readRawBillingSettings(
  db: LedgerExecutor,
): Promise<
  { key: string; updatedAt: Date; updatedBy: string | null; value: unknown }[]
> {
  return db.select().from(billingSettings);
}

function validateSetting(key: BillingSettingKey, value: unknown): void {
  switch (key) {
    case billingSettingKeys.aiMarginPercent:
      if (marginBasisPointsFrom(value) === undefined) {
        throw new LedgerError(
          "invalid_amount",
          "ai_margin_percent must be a percentage between 0 and 1000",
        );
      }
      return;
    case billingSettingKeys.aiMeteringMode:
      if (meteringModeFrom(value) === undefined) {
        throw new LedgerError(
          "invalid_draft",
          'ai_metering_mode must be "shadow" or "live"',
        );
      }
      return;
    case billingSettingKeys.paygDailyCapMicros:
      if (microsFrom(value) === undefined) {
        throw new LedgerError(
          "invalid_amount",
          "payg_daily_cap_micros must be a non-negative whole number of micro-dollars",
        );
      }
      return;
    case billingSettingKeys.paygOverdraftMicros:
      if (microsFrom(value) === undefined) {
        throw new LedgerError(
          "invalid_amount",
          "payg_overdraft_micros must be a non-negative whole number of micro-dollars",
        );
      }
      return;
    case billingSettingKeys.paygMonthlyCapMicros:
    case billingSettingKeys.sharedKeyDailyCapMicros:
    case billingSettingKeys.sharedKeyMonthlyCapMicros:
    case billingSettingKeys.sharedKeyOverdraftMicros:
      if (microsFrom(value) === undefined) {
        throw new LedgerError(
          "invalid_amount",
          `${key} must be a non-negative whole number of micro-dollars`,
        );
      }
      return;
    case billingSettingKeys.sharedKeyModelCaps:
      if (modelCapsFrom(value) === undefined) {
        throw new LedgerError(
          "invalid_amount",
          'shared_key_model_caps must be {"<model>": {"daily_micros": "...", "monthly_micros": "..."}}, whole micro-dollars',
        );
      }
      return;
    case billingSettingKeys.aiDefaultChatModel:
      if (modelNameFrom(value) === undefined) {
        throw new LedgerError(
          "invalid_draft",
          "ai_default_chat_model must be a model name",
        );
      }
      return;
  }
}

// Percent in, basis points out: "30" and "30.5" both work, and the result is
// an integer so no float ever reaches a money computation.
function marginBasisPointsFrom(value: unknown): number | undefined {
  const percent =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(percent) || percent < 0 || percent > 1000) {
    return undefined;
  }
  return Math.round(percent * 100);
}

function meteringModeFrom(value: unknown): MeteringMode | undefined {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return raw === "live" || raw === "shadow" ? raw : undefined;
}

function modelNameFrom(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,99}$/.test(value)
    ? value
    : undefined;
}

// Whole or not at all: a map with one bad number in it would drop that
// model's limit and look saved.
function modelCapsFrom(value: unknown): Record<string, ModelAllowance> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const caps: [string, ModelAllowance][] = [];
  for (const [model, entry] of Object.entries(value)) {
    if (modelNameFrom(model) === undefined || !entry || typeof entry !== "object") {
      return undefined;
    }
    const { daily_micros: daily, monthly_micros: monthly } = entry as Record<string, unknown>;
    const dailyCapMicros = microsFrom(daily ?? 0);
    const monthlyCapMicros = microsFrom(monthly ?? 0);
    if (dailyCapMicros === undefined || monthlyCapMicros === undefined) {
      return undefined;
    }
    caps.push([model, { dailyCapMicros, monthlyCapMicros }]);
  }
  return Object.fromEntries(caps);
}

function microsFrom(value: unknown): bigint | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  return undefined;
}
