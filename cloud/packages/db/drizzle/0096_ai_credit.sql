-- Paid AI use (cloud/docs/billing.md "AI credit"): a paying account may use AI
-- past the free allowance on credit, charged with its next renewal, or out of
-- a balance it paid in advance.

-- The account's own yes: when it last turned credit on, and off again.
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "ai_credit_enabled_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "ai_credit_disabled_at" timestamp with time zone;
--> statement-breakpoint
-- What a payment was for. A renewal invoice with AI use on it is two rows, the
-- plan's under the invoice's id and the AI use's under "<invoice>:ai".
ALTER TABLE "provider_payments" ADD COLUMN IF NOT EXISTS "purpose" text DEFAULT 'plan' NOT NULL;
--> statement-breakpoint
ALTER TABLE "provider_payments" DROP CONSTRAINT IF EXISTS "provider_payments_purpose_check";
--> statement-breakpoint
ALTER TABLE "provider_payments" ADD CONSTRAINT "provider_payments_purpose_check"
  CHECK ("purpose" IN ('plan', 'ai_credit', 'ai_usage'));
--> statement-breakpoint
-- What a prepayment added to the balance, or its refund took back out: the
-- payment less its tax and Stripe's fee.
ALTER TABLE "provider_payments" ADD COLUMN IF NOT EXISTS "credit_micros" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- One adjustment to one invoice: AI use put on it (positive), or balance that
-- pays part of it (negative).
CREATE TABLE IF NOT EXISTS "ai_settlements" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "account_id" uuid NOT NULL,
  "provider" text NOT NULL,
  "mode" text NOT NULL,
  "kind" text NOT NULL CHECK ("kind" IN ('renewal', 'final')),
  "subscription_id" text,
  "invoice_id" text,
  "item_id" text,
  "amount_micros" bigint NOT NULL CHECK ("amount_micros" <> 0),
  "status" text DEFAULT 'open' NOT NULL CHECK ("status" IN ('open', 'paid', 'void', 'uncollectible')),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ai_settlements_invoice_unique"
  ON "ai_settlements" ("provider", "mode", "invoice_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_settlements_account_idx" ON "ai_settlements" ("account_id", "status");
