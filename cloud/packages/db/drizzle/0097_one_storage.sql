-- One storage number a plan (cloud/docs/accounting-todo.md §0.1): photos,
-- private scenes, backups and frame logs share `storage_bytes`. The catalog's
-- stops get the numbers of plan-catalog.ts, so nobody waits for "Sync plans";
-- any other paid row keeps what its separate numbers came to. `payg` names
-- none: the free plan's is FRAMEOS_CLOUD_MAX_STORAGE_MB, 250 MB by default.
-- The old keys stay for a server from before this one and are read by nothing.
UPDATE "billing_plans" AS p
   SET "entitlements" = jsonb_set(p."entitlements", '{storage_bytes}', to_jsonb(s.gb * 1073741824::bigint)),
       "updated_at" = now()
  FROM (VALUES
    ('private-2', 1::bigint),
    ('private-5', 10),
    ('private-9', 25),
    ('private-29', 100),
    ('business-49', 500),
    ('business-99', 1024),
    ('business-199', 2048),
    ('business-499', 5120)
  ) AS s(code, gb)
 WHERE p."code" = s.code;
--> statement-breakpoint
UPDATE "billing_plans"
   SET "entitlements" = jsonb_set("entitlements", '{storage_bytes}', to_jsonb(
         coalesce(("entitlements" ->> 'photo_bytes')::bigint, 262144000)
         + coalesce(("entitlements" ->> 'private_scene_bytes')::bigint, 104857600)
         + coalesce(("entitlements" ->> 'backup_bytes')::bigint, 104857600)
         + coalesce(("entitlements" ->> 'frame_log_bytes')::bigint, 104857600))),
       "updated_at" = now()
 WHERE "code" <> 'payg'
   AND NOT "entitlements" ? 'storage_bytes';
