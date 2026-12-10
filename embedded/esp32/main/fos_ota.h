/*
 * OTA: pull a signed release app image from the frame's control plane, write
 * it to the inactive ota_0/ota_1 slot, verify, reboot. The bootloader's
 * rollback support boots the new image as "pending verify"; main calls
 * fos_ota_mark_boot_valid() once the runtime is up, otherwise the next reset
 * rolls back to the previous slot.
 *
 * One signed path for both control planes (docs/cloud-frames.md "Signed
 * OTA"): the provider — the self-hosted backend or the cloud — serves a
 * device-authed manifest `{platform, version, size, minisig, downloadUrl}`
 * naming the release's bare app image for this board's flash layout
 * (fos_ota_platform). The image streams to the inactive slot with incremental
 * BLAKE2b-512 hashing and its minisign Ed25519 signature is verified against
 * the release public key baked into the firmware (fos_ota_pubkey.h) BEFORE
 * the boot slot switches. Neither control plane holds the signing key; both
 * can only relay what a release carries.
 */
#pragma once

#include <stdbool.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

/* The release asset family this image was built for — "esp32-s3-generic",
 * "esp32-s3-16mb", "esp32-c3-generic", "esp32-8mb", … — derived from the
 * chip and the flash layout compiled in, so an OTA always fetches the image
 * whose partition table matches the one on the board. */
const char *fos_ota_platform(void);

/* Mark the running image valid (cancels pending rollback). Called after the
 * first successful render of a boot (fos_client.c), before an orderly deep
 * sleep, and on a fresh device with no Wi-Fi to lose (main.c). Idempotent:
 * only a pending-verify image is touched. */
void fos_ota_mark_boot_valid(void);
/* Whether the running image is still unconfirmed: the first boot after an
 * update, before its first render, when the next reset goes back to the image
 * from before. Nothing that image may not read is written to /state until
 * then (a graph's app in its slot: fos_scenes_graph_answer). */
bool fos_ota_boot_unconfirmed(void);
/* Backend-managed frames: GET the backend's OTA manifest, compare it to the
 * running version, download + verify the release image into the inactive
 * slot when it differs, and reboot on success. */
esp_err_t fos_ota_check_and_apply(void);
bool fos_ota_busy(void);
/* Log the last OTA verdict again (`replayed: true`) if the restart that
 * followed it swallowed the original: called on the first pass after a boot,
 * once the log uploads are live. A no-op when nothing is pending. */
void fos_ota_replay_last_line(void);
bool fos_ota_boot_request_pending(void);
esp_err_t fos_ota_run_boot_request(void);
/* A check every interval_hours (backend-managed): a timer that starts a
 * short-lived task for each check, so no stack is held between them. */
void fos_ota_start_periodic_task(uint32_t interval_hours);
/* Request an early-boot OTA check and schedule a reboot into it. The delay
 * lets HTTP and USB callers flush their acknowledgement first. */
esp_err_t fos_ota_request_check(void);

/* Let the NEXT manifest fetch install a release older than the running one.
 * Console `ota downgrade`; see the downgrade note in fos_ota.c. */
void fos_ota_allow_downgrade_once(void);

/* Whichever of the two paths this board has (a backend's, a cloud's); the
 * console's `ota` and the settings page's Install. `plane_out` may be NULL. */
esp_err_t fos_ota_request_for_control_plane(const char **plane_out);
/* A control plane that offers this board images. */
bool fos_ota_has_control_plane(void);

/* Asking the control plane whether an update exists, in a task of its own, for
 * the settings page: the same manifest and signature checks as an install,
 * with nothing downloaded. The values are the page's `updateState`
 * (system/sceneSettings/scene.nim). */
typedef enum {
    FOS_OTA_CHECK_IDLE,
    FOS_OTA_CHECK_RUNNING,
    FOS_OTA_CHECK_CURRENT,
    FOS_OTA_CHECK_AVAILABLE,
    FOS_OTA_CHECK_FAILED,
    FOS_OTA_CHECK_INSTALLING,
} fos_ota_check_t;
/* Unless a check finished under `fresh_s` seconds ago (0: always). */
void fos_ota_check_start(int fresh_s);
/* `version` is the release on offer, "" for none. */
fos_ota_check_t fos_ota_check_state(char *version, size_t cap);
/* Called (from the checking task) when the answer changes. */
void fos_ota_set_check_hook(void (*hook)(void));
/* Installs what the check found. */
esp_err_t fos_ota_install_checked(void);

/* Cloud-managed frames: the same signed path against the enrolled cloud's
 * manifest route, in its own one-shot task; a second request while one runs
 * is ignored. Triggered by the notify_update_available verb. */
void fos_ota_request_cloud_update(void);
