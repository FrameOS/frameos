-- The scenes a new frame starts with, picked one by one in the flasher (Add
-- frame, "Scenes to start with"): store scene ids, beside "the scenes from
-- that frame" (scene_source_frame_id) and with its two hops. On the claim
-- token because the browser that flashed the board may be gone by the time it
-- enrolls; on the frame until it turns active, when they are installed and the
-- list is cleared (frame-provisioning.ts). An array of uuids, checked at mint
-- and again at use: a scene pulled in between is left out.

ALTER TABLE "frame_enrollment_tokens" ADD COLUMN "starter_scene_ids" jsonb;
ALTER TABLE "frames" ADD COLUMN "starter_scene_ids" jsonb;
