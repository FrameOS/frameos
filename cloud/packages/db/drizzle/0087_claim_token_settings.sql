-- Settings every frame a claim token enrolls starts with, beside its time
-- zone: what the hardware the owner picked in the flasher says (a Samsung
-- EM32DX behind a USB disk: its folder, its picture's size, its scenes drawn
-- by the cloud; docs/usb-disk.md). Checked against the frames contract at
-- mint. Tokens minted before this column existed seed nothing.

ALTER TABLE "frame_enrollment_tokens" ADD COLUMN "settings" jsonb;
