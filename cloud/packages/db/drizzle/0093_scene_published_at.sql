-- When a scene was first public: the order of the store's Latest
-- (docs/scene-store.md "Latest"). created_at is when its draft was made, which
-- can be weeks before. Kept when a scene goes private and public again, so
-- that puts nothing back on top. NULL for a scene never public.
ALTER TABLE "store_scenes" ADD COLUMN "published_at" timestamp with time zone;

-- The scenes there are, by the audit trail (a switch to public, or a version
-- published as public), else by when they were made.
UPDATE "store_scenes" s
SET "published_at" = coalesce(
  (
    SELECT min(e."created_at") FROM "audit_events" e
    WHERE e."event_type" IN ('store.visibility_changed', 'store.scene_published')
      AND e."metadata" ->> 'visibility' = 'public'
      AND e."target" ->> 'sceneId' = s."id"::text
  ),
  s."created_at"
)
WHERE s."visibility" = 'public';
