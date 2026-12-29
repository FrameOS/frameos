-- One AI margin (owner, 2026-12-29): `ai_margin_percent`, for every account and
-- plan, and what the free allowance is counted at. The plans had one each
-- (Free 100%, the paid ones less); nothing reads those any more. The columns
-- stay, with a default, so the release before this one runs beside it.
ALTER TABLE "billing_plans" ALTER COLUMN "margin_basis_points" SET DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "subscription_periods" ALTER COLUMN "margin_basis_points" SET DEFAULT 0;
--> statement-breakpoint
-- The seeded 30% nobody has changed becomes the 50% in use.
UPDATE "billing_settings" SET "value" = '50'
 WHERE "key" = 'ai_margin_percent' AND "value" = '30' AND "updated_by" IS NULL;
