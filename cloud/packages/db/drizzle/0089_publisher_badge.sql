-- Which mark a verified publisher wears beside their name in the scene store
-- (publisherBadge.ts): the FrameOS project's own account, its staff, or
-- verified. An operator gives it, with verified_publisher_at, which stays the
-- one trust flag (the AI chat's catalog tool reads it): NULL on a verified
-- account reads as plain "verified", so nothing to backfill.

ALTER TABLE "accounts" ADD COLUMN "publisher_badge" text;
