import { and, desc, eq, lte } from "drizzle-orm";
import { aiModelPrices } from "@frameos-cloud/db";
import { LedgerError, type LedgerExecutor } from "./types";

// What a turn cost us, and what it costs the customer.
//
// Two rules hold this together, and both are easy to get wrong:
//
//  1. **One rounding step per usage record, never per token.** Prices are
//     micro-dollars per MILLION tokens, so the whole computation stays in
//     bigints and the single division at the end is the only place a
//     fraction is lost. Per-token prices were the first design and they
//     cannot even represent the cheap models: a cached gpt-4o-mini token is
//     0.075 micro-dollars, which as an integer is zero.
//
//  2. **Token counts here are disjoint.** The provider reports
//     `input_tokens` INCLUDING the cached reads and the cache writes; we split
//     them, because multiplying a total that secretly contains a
//     differently-priced part is the bug that shows up as a percent of
//     revenue and never as a crash. `splitProviderUsage` is the one door
//     provider numbers come through.

// Micro-dollars per million tokens: the unit every price in this module and
// in ai_model_prices is expressed in.
const microsPerMtok = 1_000_000n;

export interface ModelPrice {
  // What a token WRITTEN to the prompt cache costs: GPT-5.6 and later bill it
  // at 1.25x the input rate (the default 30-minute lifetime); for an older
  // model, which charges nothing extra, it is the input rate.
  cacheWriteMicrosPerMtok: bigint;
  cachedInputMicrosPerMtok: bigint;
  currency: string;
  effectiveFrom: Date | null;
  inputMicrosPerMtok: bigint;
  model: string;
  outputMicrosPerMtok: bigint;
  // Where the numbers came from: a row in ai_model_prices, or the fallback
  // table below. Snapshotted into the entry so "why did this cost that?" is
  // answerable a year later.
  source: "table" | "fallback";
}

// Disjoint token counts: `inputTokens` excludes `cachedInputTokens` and
// `cacheWriteTokens`, and `reasoningTokens` is a subset of `outputTokens`
// kept for analysis only.
export interface TokenUsage {
  cacheWriteTokens: number;
  cachedInputTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

// USD per 1M tokens, from developers.openai.com/api/docs/pricing on
// 2026-12-18 (standard tier, short context), the numbers the migrations seed
// (0043, 0063, 0071, 0072, 0092) and apps/auth-web/evals/compare-models.ts
// estimates with. This is the answer for a model nobody has priced yet: a
// missing price must not silently meter a turn at zero, and refusing to meter
// it would lose the measurement entirely. `cacheWrite` is the price of a token
// written to the prompt cache; absent, it is the input price (no extra
// charge, as on gpt-5.5 and older).
export const fallbackModelPrices: Record<
  string,
  { cacheWrite?: number; cached: number; input: number; output: number }
> = {
  // Claude, from platform.claude.com/docs/en/about-claude/pricing on
  // 2026-12-29 (5-minute cache writes; migration 0094). Haiku 5.5 costs a
  // fifth of this for a prompt of up to 100,000 tokens: one price a model is
  // all a record holds, so it is the higher.
  "claude-fable-5-2": { cacheWrite: 10, cached: 0.2, input: 8, output: 40 },
  "claude-haiku-5-5": { cacheWrite: 0.625, cached: 0.05, input: 0.5, output: 2.5 },
  "claude-opus-5-5": { cacheWrite: 5, cached: 0.2, input: 4, output: 20 },
  "claude-opus-5-6": { cacheWrite: 5, cached: 0.2, input: 4, output: 20 },
  "claude-sonnet-5-5": { cacheWrite: 2.5, cached: 0.1, input: 2, output: 10 },
  "claude-sonnet-5-6": { cacheWrite: 2.5, cached: 0.1, input: 2, output: 10 },
  // Chosen as chat models in account settings (the field is free text).
  // gpt-image-2's output is priced at its image-output rate.
  "gpt-4.1-mini": { cached: 0.1, input: 0.4, output: 1.6 },
  "gpt-4o-mini": { cached: 0.075, input: 0.15, output: 0.6 },
  // The voice chat's transcription until 2026-12-18 (shut down 2027-02-26):
  // its input tokens are almost all audio tokens ($3/M; text input is
  // $1.25/M), so the audio rate is the honest single number.
  "gpt-4o-mini-transcribe": { cached: 3, input: 3, output: 5 },
  "gpt-5.5": { cached: 0.5, input: 5, output: 30 },
  "gpt-5.6-luna": { cacheWrite: 0.25, cached: 0.02, input: 0.2, output: 1.2 },
  // The promotional $4 / $0.40 / $20 ended after 2026-11-21 (migration 0092
  // dates the list price from 2026-11-22).
  "gpt-5.6-sol": { cacheWrite: 6.25, cached: 0.5, input: 5, output: 30 },
  "gpt-5.6-terra": { cacheWrite: 2.5, cached: 0.2, input: 2, output: 12 },
  "gpt-6-astra": { cacheWrite: 12.5, cached: 1, input: 10, output: 50 },
  "gpt-6-luna": { cacheWrite: 0.125, cached: 0.01, input: 0.1, output: 0.5 },
  "gpt-6-sol": { cacheWrite: 2.5, cached: 0.2, input: 2, output: 10 },
  "gpt-6.1-sol": { cacheWrite: 2.5, cached: 0.1, input: 2, output: 10 },
  // The chat's default from 2026-10-29 to 2026-12-18.
  "gpt-6.1-terra": { cacheWrite: 1.25, cached: 0.05, input: 1, output: 5 },
  "gpt-6.2-astra": { cacheWrite: 10, cached: 0.4, input: 8, output: 40 },
  // The chat's default since 2026-12-29 (frontend/src/utils/aiChatModels.ts).
  "gpt-6.2-sol": { cacheWrite: 2.5, cached: 0.1, input: 2, output: 10 },
  // The chat's default from 2026-12-18 to 2026-12-29.
  "gpt-6.3-astra": { cacheWrite: 10, cached: 0.4, input: 8, output: 40 },
  "gpt-image-2": { cached: 1.25, input: 5, output: 30 },
  // The voice chat's transcription since 2026-12-18. It bills by the SECOND
  // of audio ($0.0045 a minute) and reports `usage: {type: "duration",
  // seconds}`, so its unit is a second, metered as input: $75 per million
  // seconds.
  "gpt-transcribe": { cached: 75, input: 75, output: 0 },
};

// A model we have never seen at all. Zero would meter it free and hide the
// spend; the priciest thing we know of overstates it, which is the direction
// an unknown cost should err in, and the snapshot says `estimated` so the
// admin books can show which rows are guesses. Derived from the table, each
// rate the highest of its column, so a pricier model added above can never
// again be metered below its cost by this guess (gpt-6-astra and
// gpt-6.3-astra were, at the old fixed $5 / $0.50 / $30).
export const unknownModelPrice = (() => {
  // Token prices only: gpt-transcribe's unit is a second of audio.
  const known = Object.entries(fallbackModelPrices)
    .filter(([model]) => model !== "gpt-transcribe")
    .map(([, price]) => price);
  const highest = (rate: (price: (typeof known)[number]) => number) =>
    Math.max(...known.map(rate));
  return {
    cacheWrite: highest((price) => price.cacheWrite ?? price.input),
    cached: highest((price) => price.cached),
    input: highest((price) => price.input),
    output: highest((price) => price.output),
  };
})();

// Dollars per 1M tokens -> micro-dollars per 1M tokens, exactly. Prices are
// quoted to at most six decimal places of a dollar per million, which is
// what makes this a safe integer conversion rather than a rounding.
function dollarsPerMtokToMicros(dollars: number): bigint {
  const micros = Math.round(dollars * 1_000_000);
  if (!Number.isSafeInteger(micros)) {
    throw new LedgerError(
      "invalid_amount",
      `${dollars} dollars per million tokens is not an exact micro-dollar price`,
    );
  }
  return BigInt(micros);
}

// OpenAI answers a request for `gpt-5.5` with `model: "gpt-5.5-2026-04-23"`
// — the dated snapshot it actually served — and the meter records that
// name, because it is what the provider's invoice will say. The price does
// not change with the snapshot date, so a lookup that finds no row for the
// dated name tries the base name before giving up. Only a trailing
// `-YYYY-MM-DD` counts; the same suffix nowhere else is somebody's model
// name, not a snapshot.
export function baseModelName(model: string): string {
  return model.replace(/-\d{4}-\d{2}-\d{2}$/, "");
}

export function fallbackModelPrice(model: string): ModelPrice {
  const known =
    fallbackModelPrices[model] ?? fallbackModelPrices[baseModelName(model)];
  const price = known ?? unknownModelPrice;
  return {
    cacheWriteMicrosPerMtok: dollarsPerMtokToMicros(price.cacheWrite ?? price.input),
    cachedInputMicrosPerMtok: dollarsPerMtokToMicros(price.cached),
    currency: "USD",
    effectiveFrom: null,
    inputMicrosPerMtok: dollarsPerMtokToMicros(price.input),
    model,
    outputMicrosPerMtok: dollarsPerMtokToMicros(price.output),
    source: "fallback",
  };
}

// The price in force for a model at a moment. Effective-dated: a price
// change is a new row, and a turn metered late still prices at what was
// current when it ran. A dated snapshot name with no row of its own prices
// at its base model's row (see baseModelName); the snapshot written into
// the record names the row that priced it, so `pricing.model` may be the
// base name while `ai_usage_records.model` keeps what the provider said.
export async function resolveModelPrice(
  db: LedgerExecutor,
  model: string,
  at: Date = new Date(),
): Promise<ModelPrice> {
  const base = baseModelName(model);
  const candidates = base === model ? [model] : [model, base];
  for (const name of candidates) {
    const [row] = await db
      .select()
      .from(aiModelPrices)
      .where(
        and(eq(aiModelPrices.model, name), lte(aiModelPrices.effectiveFrom, at)),
      )
      .orderBy(desc(aiModelPrices.effectiveFrom))
      .limit(1);
    if (row) {
      return tablePrice(row);
    }
  }
  return fallbackModelPrice(model);
}

function tablePrice(
  row: typeof aiModelPrices.$inferSelect,
): ModelPrice {
  return {
    // A row with no write price is a model that charges none: writes cost
    // what plain input does.
    cacheWriteMicrosPerMtok: row.cacheWriteMicrosPerMtok ?? row.inputMicrosPerMtok,
    cachedInputMicrosPerMtok: row.cachedInputMicrosPerMtok,
    currency: row.currency,
    effectiveFrom: row.effectiveFrom,
    inputMicrosPerMtok: row.inputMicrosPerMtok,
    model: row.model,
    outputMicrosPerMtok: row.outputMicrosPerMtok,
    source: "table",
  };
}

// Provider usage -> our disjoint counts. OpenAI's `input_tokens` includes
// the cached reads and the cache writes, and its `output_tokens` includes
// reasoning; the first two are price differences and so have to be
// separated, the third is not and so is left alone.
export function splitProviderUsage(usage: {
  cacheWriteTokens?: number | undefined;
  cachedInputTokens?: number | undefined;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  reasoningTokens?: number | undefined;
}): TokenUsage {
  const count = (value: number | undefined) =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? Math.round(value)
      : 0;
  const reportedInput = count(usage.inputTokens);
  // A provider that reports more cached or written tokens than input tokens
  // is reporting nonsense; clamp rather than bill a negative, the reads
  // first (the cheaper part, so a clamp never undercharges).
  const cachedInputTokens = count(usage.cachedInputTokens);
  const cacheWriteTokens = Math.min(
    count(usage.cacheWriteTokens),
    Math.max(0, reportedInput - cachedInputTokens),
  );
  return {
    cacheWriteTokens,
    cachedInputTokens,
    inputTokens: Math.max(0, reportedInput - cachedInputTokens - cacheWriteTokens),
    outputTokens: count(usage.outputTokens),
    reasoningTokens: count(usage.reasoningTokens),
  };
}

// Integer division, half away from zero. The one rounding step in the whole
// pricing path.
export function divideRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new LedgerError("invalid_amount", "Cannot divide by a non-positive denominator");
  }
  const negative = numerator < 0n;
  const absolute = negative ? -numerator : numerator;
  const rounded = (absolute * 2n + denominator) / (denominator * 2n);
  return negative ? -rounded : rounded;
}

// What the provider charges for this turn, in micro-dollars.
export function providerCostMicros(usage: TokenUsage, price: ModelPrice): bigint {
  const weighted =
    BigInt(usage.inputTokens) * price.inputMicrosPerMtok +
    BigInt(usage.cachedInputTokens) * price.cachedInputMicrosPerMtok +
    BigInt(usage.cacheWriteTokens) * price.cacheWriteMicrosPerMtok +
    BigInt(usage.outputTokens) * price.outputMicrosPerMtok;
  return divideRoundHalfUp(weighted, microsPerMtok);
}

// Cost plus margin. Basis points rather than percent so "30.5%" is
// expressible without a float creeping into a money computation.
export function applyMarginMicros(
  costMicros: bigint,
  marginBasisPoints: number,
): bigint {
  if (!Number.isInteger(marginBasisPoints) || marginBasisPoints < 0) {
    throw new LedgerError(
      "invalid_amount",
      `Margin must be a non-negative whole number of basis points, got ${marginBasisPoints}`,
    );
  }
  return divideRoundHalfUp(
    costMicros * BigInt(10_000 + marginBasisPoints),
    10_000n,
  );
}

export interface PricedUsage {
  costMicros: bigint;
  currency: string;
  price: ModelPrice;
  priceMicros: bigint;
  // Exactly what went into the two numbers, ready to be written into
  // ai_usage_records.pricing and the ledger entry's metadata.
  snapshot: Record<string, unknown>;
  usage: TokenUsage;
}

// The whole computation for one turn: cost when the key was ours, price when
// the customer is the one paying for it.
export function priceUsage(input: {
  // Do we pay the provider for this turn? False for a turn on the
  // customer's own key.
  billable: boolean;
  marginBasisPoints: number;
  price: ModelPrice;
  usage: TokenUsage;
}): PricedUsage {
  const costMicros = providerCostMicros(input.usage, input.price);
  const priceMicros = input.billable
    ? applyMarginMicros(costMicros, input.marginBasisPoints)
    : 0n;
  return {
    costMicros,
    currency: input.price.currency,
    price: input.price,
    priceMicros,
    snapshot: {
      cacheWriteMicrosPerMtok: input.price.cacheWriteMicrosPerMtok.toString(),
      cachedInputMicrosPerMtok: input.price.cachedInputMicrosPerMtok.toString(),
      currency: input.price.currency,
      effectiveFrom: input.price.effectiveFrom?.toISOString() ?? null,
      inputMicrosPerMtok: input.price.inputMicrosPerMtok.toString(),
      marginBasisPoints: input.marginBasisPoints,
      model: input.price.model,
      outputMicrosPerMtok: input.price.outputMicrosPerMtok.toString(),
      priceSource: input.price.source,
    },
    usage: input.usage,
  };
}
