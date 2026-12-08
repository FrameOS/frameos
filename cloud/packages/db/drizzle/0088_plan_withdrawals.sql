-- A consumer's withdrawal from the contract for a paid plan, submitted
-- through the online withdrawal function (Consumer Rights Directive art.
-- 11a; cloud/docs/billing.md "Withdrawing within 14 days"). The statement,
-- not the refund: an operator hands the payment back at the payment
-- provider. One per subscription, so submitting twice is one statement.
CREATE TABLE "plan_withdrawals" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "account_id" uuid NOT NULL REFERENCES "accounts"("id") ON DELETE CASCADE,
  -- The payment provider's subscription the statement is about.
  "subscription_ref" text NOT NULL,
  "plan_code" text NOT NULL,
  -- What the consumer confirmed: their name, and the address the
  -- acknowledgement was sent to (NULL when the account has none).
  "name" text NOT NULL,
  "email" text,
  "submitted_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX "plan_withdrawals_subscription_unique" ON "plan_withdrawals" ("subscription_ref");
CREATE INDEX "plan_withdrawals_account_idx" ON "plan_withdrawals" ("account_id");
