-- A person's report of something the AI chat wrote (docs/ai-chat.md
-- "Reporting a reply"; Google Play asks for it of every app with a chat).
-- The reply is copied from the chat's own row, so the report still says
-- what it is about after the chat is deleted. Kept 90 days whatever its
-- status (scripts/db-cleanup.sh), and gone with the account.
CREATE TABLE "ai_reply_reports" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "account_id" uuid NOT NULL REFERENCES "accounts"("id") ON DELETE CASCADE,
  "chat_id" uuid REFERENCES "ai_chats"("id") ON DELETE SET NULL,
  -- ai_chat_messages.id, unreferenced: the message goes with its chat.
  "message_id" bigint NOT NULL,
  "reply" text NOT NULL,
  "tool" text,
  "reason" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "resolved_at" timestamp with time zone,
  "resolved_by_account_id" uuid REFERENCES "accounts"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

-- One report per reply: a chat has one owner, so one reporter.
CREATE UNIQUE INDEX "ai_reply_reports_message_unique" ON "ai_reply_reports" ("message_id");
CREATE INDEX "ai_reply_reports_account_idx" ON "ai_reply_reports" ("account_id");
CREATE INDEX "ai_reply_reports_chat_idx" ON "ai_reply_reports" ("chat_id") WHERE "chat_id" IS NOT NULL;
CREATE INDEX "ai_reply_reports_resolved_by_idx" ON "ai_reply_reports" ("resolved_by_account_id") WHERE "resolved_by_account_id" IS NOT NULL;
CREATE INDEX "ai_reply_reports_status_idx" ON "ai_reply_reports" ("status", "created_at");
