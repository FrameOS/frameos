-- Claude in the AI chat: the prices of its models, from
-- platform.claude.com/docs/en/about-claude/pricing on 2026-12-29, USD per 1M
-- tokens (5-minute cache writes, the lifetime the chat asks for);
-- ledger/src/pricing.ts carries the same as its fallback. Claude reports the
-- cached reads and the cache writes apart from input_tokens; auth-web's
-- anthropic.ts adds them up again, so the ledger splits both providers' usage
-- the same way.
--
-- claude-haiku-5-5 is $0.10 / $0.50 for a prompt of up to 100,000 tokens and
-- five times that beyond. A record holds one price, so it is the higher.
INSERT INTO "ai_model_prices"
  ("model", "input_micros_per_mtok", "cached_input_micros_per_mtok", "output_micros_per_mtok", "cache_write_micros_per_mtok", "effective_from", "note")
VALUES
  ('claude-opus-5-6',   4000000, 200000, 20000000,  5000000, '1970-01-01T00:00:00Z', 'AI chat, offered on the shared keys'),
  ('claude-sonnet-5-6', 2000000, 100000, 10000000,  2500000, '1970-01-01T00:00:00Z', 'AI chat, offered on the shared keys'),
  ('claude-fable-5-2',  8000000, 200000, 40000000, 10000000, '1970-01-01T00:00:00Z', 'chosen as a chat model in account settings'),
  ('claude-opus-5-5',   4000000, 200000, 20000000,  5000000, '1970-01-01T00:00:00Z', 'chosen as a chat model in account settings'),
  ('claude-sonnet-5-5', 2000000, 100000, 10000000,  2500000, '1970-01-01T00:00:00Z', 'chosen as a chat model in account settings'),
  ('claude-haiku-5-5',   500000,  50000,  2500000,   625000, '1970-01-01T00:00:00Z', 'chosen as a chat model in account settings; the price over 100,000 tokens')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- What we owe Anthropic, apart from what we owe OpenAI (rules/ai-usage.ts v3).
INSERT INTO "ledger_accounts" ("code", "type", "normal_side", "group_id")
SELECT a."code", a."type", a."normal_side", g."id"
  FROM (VALUES
    ('liability:accrued:anthropic', 'liability', 'credit', 'liabilities'),
    ('expense:cogs:anthropic', 'expense', 'debit', 'cost_of_revenue')
  ) AS a("code", "type", "normal_side", "group_code")
  JOIN "ledger_account_groups" g ON g."code" = a."group_code"
ON CONFLICT ("code") DO NOTHING;
