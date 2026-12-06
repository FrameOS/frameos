#pragma once

#include <stdbool.h>
#include <stddef.h>

#include "esp_err.h"
#include "fos_config.h"
#include "cJSON.h"

/* Pull declarative settings and apply them without a rebuild. Runs on the
 * render task, next to the scenes sync, ETag'd against one of two sources:
 *
 *  - a FrameOS backend (GET /api/frames/{id}/embedded/settings) — the `frame`
 *    subset (interval, name, render mode, deep sleep, wake schedule), the
 *    schedule, and the service-settings groups at the payload root;
 *  - failing that, a cloud provider (GET /api/frames/{uuid}/service-settings,
 *    docs/cloud-frames.md) — the six cloud-owned service-settings groups
 *    under `settings`. Only while `settings:services` has been announced.
 *
 * Both feed frameos_nim_apply_service_settings, which replaces the groups the
 * payload carries and deletes the ones it does not. */
esp_err_t fos_settings_sync(bool force);
/* The ETag of the backend settings payload the device holds ("" when the
 * settings come from a cloud provider or nothing was pulled yet): what the
 * commands pull reports, so the backend can tell a queued settings deploy
 * has been applied (fos_commands.c). */
const char *fos_settings_etag(void);
/* fos_settings_sync in two halves, for a frame whose backend round trips run
 * on fos_client.c's backend link task. fos_settings_fetch is the network half
 * (the conditional GET, the provider's schedule, a sync asked for, the parse)
 * and applies nothing: any task. It returns what to apply, or NULL when there
 * is nothing (304, not due, unconfigured, a failure). fos_settings_apply
 * applies it and frees it: the render task, like fos_settings_sync. */
typedef struct fos_settings_fetched fos_settings_fetched_t;
fos_settings_fetched_t *fos_settings_fetch(bool force);
esp_err_t fos_settings_apply(fos_settings_fetched_t *fetched);
/* What fos_settings_apply would have freed, unapplied. */
void fos_settings_fetched_free(fos_settings_fetched_t *fetched);
/* Which declarative settings differ between two config snapshots, as the
 * wire's snake_case keys with their new values ("deep_sleep_on_battery=false,
 * interval=900"), for the log line that confirms what a settings push or
 * poll actually changed on the device. Empty string when nothing did. */
void fos_settings_describe_changes(const fos_config_t *before, const fos_config_t *after,
                                   char *out, size_t out_len);
void fos_settings_request_sync(void);

/* A cloud session reached `ready`. Pass whether its scopes list contained
 * `settings:services`: true enables the provider source, lifts a block left by
 * an earlier `403 insufficient_scope`, and requests one pull before the next
 * render. False does nothing at all — a device's scope list is additive and
 * never forgets, so a revocation is the provider's 403, not a quiet scope. */
void fos_settings_cloud_scope_granted(bool granted);
/* Has `settings:services` been announced at any point this boot? Gates the
 * `refresh_service_settings` verb. */
/* frame.json's `palette` object → its colour list as compact JSON in `out`
 * ("" for an empty list); false for a malformed list or one that does not
 * fit. Shared by the settings poll and the cloud's set_settings. */
bool fos_settings_palette_text(const cJSON *palette, char *out, size_t out_len);

/* The USB disk panel's settings in `obj` (usb_disk_panel.h), spelled as
 * frame.json spells them (`camel`: usbFolder, usbFile, usbReplugMs, usbInks,
 * usbWidth, usbHeight) or as the cloud contract does (usb_folder, usb_file,
 * usb_replug_ms, usb_inks, usb_width, usb_height): into `config`, true when
 * one changed. A value the stick cannot take is left out. Shared by the settings
 * poll and the cloud's set_settings. Where the picture goes and how it is put
 * in are live (fos_usb_disk_config_changed); its size takes a restart. */
bool fos_settings_usb_disk(const cJSON *obj, fos_config_t *config, bool camel);
bool fos_settings_usb_size(const cJSON *obj, fos_config_t *config, bool camel);

bool fos_settings_cloud_scope(void);

/* Cloud-only frames: apply the NVS copy of the service-settings groups
 * saved by the last successful pull, before the first render — a deep-sleep
 * frame's only pass runs before its session's `ready` could ask for a pull.
 * True when a copy was applied; `ready` then skips the network pull while
 * the copy is under 6 h old (the provider's `refresh_service_settings`
 * nudge still forces one). Call once at boot after the Nim runtime is up. */
bool fos_settings_boot_apply_cache(void);
/* Drop the NVS copy: on a `403 insufficient_scope`, and when the frame
 * leaves cloud management. */
void fos_settings_forget_cache(void);
