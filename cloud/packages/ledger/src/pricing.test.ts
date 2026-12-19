import { describe, expect, it } from "vitest";
import {
  applyMarginMicros,
  baseModelName,
  divideRoundHalfUp,
  fallbackModelPrice,
  fallbackModelPrices,
  priceUsage,
  providerCostMicros,
  splitProviderUsage,
  unknownModelPrice,
  type ModelPrice,
} from "./pricing";
import { LedgerError } from "./types";

// gpt-5.6-terra: $2 / $0.20 / $12 per 1M input / cached / output, $2.50 a
// cache write.
const terra: ModelPrice = {
  cacheWriteMicrosPerMtok: 2_500_000n,
  cachedInputMicrosPerMtok: 200_000n,
  currency: "USD",
  effectiveFrom: new Date("1970-01-01T00:00:00.000Z"),
  inputMicrosPerMtok: 2_000_000n,
  model: "gpt-5.6-terra",
  outputMicrosPerMtok: 12_000_000n,
  source: "table",
};

describe("provider usage", () => {
  // OpenAI reports input_tokens INCLUDING the cached ones. Metering them as
  // separate line items would bill the cached half twice, once at each price.
  it("separates cached input from the total the provider reports", () => {
    expect(
      splitProviderUsage({
        cachedInputTokens: 12_000,
        inputTokens: 52_000,
        outputTokens: 30_000,
        reasoningTokens: 8_000,
      }),
    ).toEqual({
      cacheWriteTokens: 0,
      cachedInputTokens: 12_000,
      inputTokens: 40_000,
      outputTokens: 30_000,
      reasoningTokens: 8_000,
    });
  });

  // GPT-5.6 and later report the tokens written to the prompt cache inside
  // input_tokens too, and bill them at 1.25x the input rate.
  it("separates the cache writes as well", () => {
    expect(
      splitProviderUsage({
        cacheWriteTokens: 6_812,
        cachedInputTokens: 0,
        inputTokens: 6_815,
        outputTokens: 8,
      }),
    ).toEqual({
      cacheWriteTokens: 6_812,
      cachedInputTokens: 0,
      inputTokens: 3,
      outputTokens: 8,
      reasoningTokens: 0,
    });
  });

  it("clamps nonsense rather than metering a negative", () => {
    expect(
      splitProviderUsage({ cachedInputTokens: 900, inputTokens: 100 }),
    ).toEqual({
      cacheWriteTokens: 0,
      cachedInputTokens: 900,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    });
    // More writes than the input left after the reads: the writes are cut,
    // never the cheaper reads.
    expect(
      splitProviderUsage({ cacheWriteTokens: 500, cachedInputTokens: 600, inputTokens: 1_000 }),
    ).toEqual({
      cacheWriteTokens: 400,
      cachedInputTokens: 600,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    });
    expect(splitProviderUsage({})).toEqual({
      cacheWriteTokens: 0,
      cachedInputTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    });
  });
});

describe("pricing a turn", () => {
  // The worked example from the design doc, §3.2: 40k uncached input, 12k
  // cached, 30k output on terra costs 40000x2 + 12000x0.2 + 30000x12
  // micro-dollars = 442,400, and at a 30% margin prices at 575,120.
  it("computes the documented cost and price exactly", () => {
    const usage = splitProviderUsage({
      cachedInputTokens: 12_000,
      inputTokens: 52_000,
      outputTokens: 30_000,
      reasoningTokens: 0,
    });
    expect(providerCostMicros(usage, terra)).toBe(442_400n);

    const priced = priceUsage({
      billable: true,
      marginBasisPoints: 3_000,
      price: terra,
      usage,
    });
    expect(priced.costMicros).toBe(442_400n);
    expect(priced.priceMicros).toBe(575_120n);
    expect(priced.snapshot).toMatchObject({
      inputMicrosPerMtok: "2000000",
      marginBasisPoints: 3_000,
      model: "gpt-5.6-terra",
      priceSource: "table",
    });
  });

  // A turn on the customer's own key: we still measure what it burned, but
  // there is nothing to charge them for — they paid the provider directly.
  it("prices a non-billable turn at zero and still costs it out", () => {
    const priced = priceUsage({
      billable: false,
      marginBasisPoints: 3_000,
      price: terra,
      usage: splitProviderUsage({ inputTokens: 1_000, outputTokens: 1_000 }),
    });
    expect(priced.costMicros).toBe(14_000n);
    expect(priced.priceMicros).toBe(0n);
  });

  // One rounding step per record, not per token: a single output token on a
  // model priced at $12/1M is 12 micro-dollars, and a single cached token on
  // gpt-4o-mini is a fifteenth of one — which per-token integer prices could
  // not represent at all, and which the per-million unit rounds exactly once.
  it("rounds once, at the record, half away from zero", () => {
    expect(divideRoundHalfUp(1_500_000n, 1_000_000n)).toBe(2n);
    expect(divideRoundHalfUp(1_499_999n, 1_000_000n)).toBe(1n);
    expect(divideRoundHalfUp(-1_500_000n, 1_000_000n)).toBe(-2n);
    expect(() => divideRoundHalfUp(1n, 0n)).toThrow(LedgerError);

    const mini = fallbackModelPrice("gpt-4o-mini");
    expect(mini.cachedInputMicrosPerMtok).toBe(75_000n);
    // 3 cached tokens at $0.075/1M = 0.225 micro-dollars, which rounds to 0
    // — and 7 of them to 1. Neither is expressible at all if the price
    // itself has to be a whole number of micro-dollars per token.
    expect(
      providerCostMicros(splitProviderUsage({ cachedInputTokens: 3, inputTokens: 3 }), mini),
    ).toBe(0n);
    expect(
      providerCostMicros(splitProviderUsage({ cachedInputTokens: 7, inputTokens: 7 }), mini),
    ).toBe(1n);
  });

  it("applies a fractional margin without a float reaching the money", () => {
    // 12.5% of 442,400 is 55,300 exactly.
    expect(applyMarginMicros(442_400n, 1_250)).toBe(497_700n);
    expect(applyMarginMicros(0n, 3_000)).toBe(0n);
    expect(() => applyMarginMicros(1n, -1)).toThrow(LedgerError);
    expect(() => applyMarginMicros(1n, 30.5)).toThrow(LedgerError);
  });

  // A model nobody has priced must not meter free: an unknown price that
  // reads as zero would hide the whole of its spend.
  it("falls back to a deliberately conservative price for an unknown model", () => {
    const unknown = fallbackModelPrice("gpt-9.9-unreleased");
    expect(unknown.source).toBe("fallback");
    expect(unknown.inputMicrosPerMtok).toBeGreaterThan(0n);
    expect(unknown.outputMicrosPerMtok).toBeGreaterThan(0n);
  });

  // ...and must not meter BELOW a model we know: the fixed $5 / $30 guess it
  // used to be sat under gpt-6-astra and gpt-6.3-astra.
  it("guesses an unknown model at least as dear as every token-priced model", () => {
    for (const [model, price] of Object.entries(fallbackModelPrices)) {
      if (model === "gpt-transcribe") continue;
      expect(unknownModelPrice.input, model).toBeGreaterThanOrEqual(price.input);
      expect(unknownModelPrice.cached, model).toBeGreaterThanOrEqual(price.cached);
      expect(unknownModelPrice.output, model).toBeGreaterThanOrEqual(price.output);
      expect(unknownModelPrice.cacheWrite, model).toBeGreaterThanOrEqual(price.cacheWrite ?? price.input);
    }
  });

  it("prices a cache write at its own rate, and at the input rate where there is none", () => {
    const usage = splitProviderUsage({ cacheWriteTokens: 1_000_000, inputTokens: 1_000_000 });
    expect(providerCostMicros(usage, fallbackModelPrice("gpt-6.3-astra"))).toBe(10_000_000n);
    expect(providerCostMicros(usage, fallbackModelPrice("gpt-6.1-terra"))).toBe(1_250_000n);
    expect(providerCostMicros(usage, fallbackModelPrice("gpt-5.5"))).toBe(5_000_000n);
  });
});

describe("dated model snapshots", () => {
  // OpenAI serves `gpt-5.5` as `gpt-5.5-2026-04-23` and reports the latter;
  // the price is the base model's, whatever the date.
  it("strips exactly one trailing -YYYY-MM-DD", () => {
    expect(baseModelName("gpt-5.5-2026-04-23")).toBe("gpt-5.5");
    expect(baseModelName("gpt-5.6-terra")).toBe("gpt-5.6-terra");
    expect(baseModelName("gpt-4o-mini-2024-07-18")).toBe("gpt-4o-mini");
    expect(baseModelName("2026-04-23")).toBe("2026-04-23");
    expect(baseModelName("gpt-5.5-2026-04-23-preview")).toBe(
      "gpt-5.5-2026-04-23-preview",
    );
  });

  it("prices a dated snapshot from its base model's fallback, not the unknown row", () => {
    const dated = fallbackModelPrice("gpt-5.6-terra-2026-04-23");
    expect(dated.inputMicrosPerMtok).toBe(2_000_000n);
    expect(dated.cachedInputMicrosPerMtok).toBe(200_000n);
    expect(dated.outputMicrosPerMtok).toBe(12_000_000n);
    expect(dated.source).toBe("fallback");
  });
});
