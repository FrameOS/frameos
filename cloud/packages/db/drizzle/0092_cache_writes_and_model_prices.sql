-- Prompt-cache writes, and the prices of the models the AI surfaces run on
-- since 2026-12-18 (the chat's DEFAULT_CHAT_MODEL in
-- apps/auth-web/src/lib/ai/openai.ts, the converter's DEFAULT_CONVERT_MODEL,
-- the voice chat's TRANSCRIPTION_MODEL). Numbers from
-- developers.openai.com/api/docs/pricing on 2026-12-18, USD per 1M tokens
-- (standard tier, short context); ledger/src/pricing.ts carries the same as
-- its fallback.
--
-- 1. Cache writes. GPT-5.6 and later bill a token written to the prompt cache
--    at 1.25x the input rate (the default 30-minute lifetime), and report it
--    as input_tokens_details.cache_write_tokens, INSIDE input_tokens. The
--    ledger priced every such token as plain input: a gpt-6.1-terra scene
--    turn writes a fifth of its input, so it was metered about 19% low.
--    NULL is a model that charges nothing for a write (gpt-5.5 and older):
--    its writes cost what plain input does.
ALTER TABLE "ai_model_prices"
  ADD COLUMN "cache_write_micros_per_mtok" bigint
  CHECK ("cache_write_micros_per_mtok" IS NULL OR "cache_write_micros_per_mtok" >= 0);
-- Disjoint like the others: input_tokens no longer holds the writes.
ALTER TABLE "ai_usage_records"
  ADD COLUMN "cache_write_tokens" integer NOT NULL DEFAULT 0
  CHECK ("cache_write_tokens" >= 0);

-- The write price of rows that exist: a dimension the rows never had, filled
-- in, not a price change (those are new rows). Records already metered keep
-- the snapshot they were priced at.
UPDATE "ai_model_prices" SET "cache_write_micros_per_mtok" = 2500000 WHERE "model" = 'gpt-5.6-terra';
UPDATE "ai_model_prices" SET "cache_write_micros_per_mtok" = 250000 WHERE "model" = 'gpt-5.6-luna';
UPDATE "ai_model_prices" SET "cache_write_micros_per_mtok" = 125000 WHERE "model" = 'gpt-6-luna';
UPDATE "ai_model_prices" SET "cache_write_micros_per_mtok" = 1250000 WHERE "model" = 'gpt-6.1-terra';

-- 2. New rows. gpt-5.6-sol's promotional price ran "at least through
--    November 21, 2026"; the list price is dated from the day after. The
--    others had no row and metered at the unknown-model guess, which sat
--    BELOW the astras' real price. gpt-transcribe bills by the second of
--    audio ($0.0045 a minute) and is metered one input unit a second.
INSERT INTO "ai_model_prices"
  ("model", "input_micros_per_mtok", "cached_input_micros_per_mtok", "output_micros_per_mtok", "cache_write_micros_per_mtok", "effective_from", "note")
VALUES
  ('gpt-5.6-sol',    5000000,  500000, 30000000,  6250000, '2026-11-22T00:00:00Z', 'list price after the promotion'),
  ('gpt-6.3-astra',  8000000,  400000, 40000000, 10000000, '1970-01-01T00:00:00Z', 'AI chat and scene converter default'),
  ('gpt-6.2-astra',  8000000,  400000, 40000000, 10000000, '1970-01-01T00:00:00Z', 'chosen as a chat model in account settings'),
  ('gpt-6-astra',   10000000, 1000000, 50000000, 12500000, '1970-01-01T00:00:00Z', 'chosen as a chat model in account settings'),
  ('gpt-6.2-sol',    2000000,  100000, 10000000,  2500000, '1970-01-01T00:00:00Z', 'chosen as a chat model in account settings'),
  ('gpt-6.1-sol',    2000000,  100000, 10000000,  2500000, '1970-01-01T00:00:00Z', 'chosen as a chat model in account settings'),
  ('gpt-6-sol',      2000000,  200000, 10000000,  2500000, '1970-01-01T00:00:00Z', 'chosen as a chat model in account settings'),
  ('gpt-transcribe', 75000000, 75000000,       0,     NULL, '1970-01-01T00:00:00Z', 'voice transcription, per SECOND of audio ($0.0045/min)')
ON CONFLICT DO NOTHING;
