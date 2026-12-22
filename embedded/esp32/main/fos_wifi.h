/*
 * Wi-Fi manager: STA with stored credentials, SoftAP provisioning portal
 * (DNS hijack + captive portal page served by fos_http) as fallback.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
#include "fos_wifi_networks.h"

typedef enum {
    FOS_WIFI_OFFLINE = 0,
    FOS_WIFI_CONNECTING,
    FOS_WIFI_CONNECTED,
    FOS_WIFI_PORTAL,
} fos_wifi_state_t;

esp_err_t fos_wifi_init(void);
/* Connect with stored credentials; blocks up to timeout_ms. */
esp_err_t fos_wifi_connect(uint32_t timeout_ms);
/* SoftAP "FrameOS-XXXX" (WPA2, per-device passphrase — see fos_wifi_ap_psk)
 * + DNS hijack; portal pages come from fos_http. */
esp_err_t fos_wifi_start_portal(void);
/* The provisioning portal keeps retrying the stored network in APSTA mode.
 * Once the station gets an address the open AP is stopped and this callback
 * runs (from a worker task, never the event loop) so the caller can restart
 * its services in station mode. Registering after the recovery already
 * happened runs the callback right away. */
typedef void (*fos_wifi_portal_exit_cb)(void);
void fos_wifi_set_portal_exit_cb(fos_wifi_portal_exit_cb cb);
fos_wifi_state_t fos_wifi_state(void);
/* Off the network and the radio stopped, right before a deep sleep, whose
 * wake is a boot: an access point nobody said goodbye to keeps the link for
 * minutes and refused the first join of every wake inside them (the
 * reTerminal Sticky, 2026-12-22: 20 of 20, none after 7 and 10 minutes). */
void fos_wifi_leave(void);
/* Whether the frame runs on its cell (the render task's power read): the radio
 * rests between beacons then, on a frame that stays awake too. */
void fos_wifi_set_on_battery(bool on_battery);
/* IP as string when connected, AP IP in portal mode, else "". */
const char *fos_wifi_ip(void);
/* True when `local_addr` (an IPv4 address in network byte order, as
 * getsockname() returns it for an accepted socket) is the provisioning
 * soft-AP's own address — i.e. the connection arrived over the hotspot, not
 * the station link. False when the AP is not up, or when the station holds
 * the same address (a LAN numbered like the hotspot), so a LAN peer can
 * never pass for a hotspot one. */
bool fos_wifi_addr_is_portal_ap(uint32_t local_addr);
const char *fos_wifi_ap_ssid(void);
/* The portal AP passphrase. Minted from hardware entropy and stored in NVS
 * the first time it is needed (this call or the portal start), so it is the
 * same every boot and can be read off the status screen or the console. */
const char *fos_wifi_ap_psk(void);
int fos_wifi_rssi(void);
/* Drops of an established station link since boot: how many, the 802.11
 * reason code of the last one (WIFI_REASON_*), and how long the last one
 * that came back stayed down (0 until one has). */
void fos_wifi_drop_stats(uint32_t *drops, uint8_t *last_reason, uint32_t *last_down_ms);
/* Wait up to timeout for SNTP time sync after connecting; not at all when the
 * clock is set already (kept through a sleep or a restart, or from the board's
 * RTC). A timeout of 0 starts the sync and returns at once: the clock is set when the pool
 * answers, and fos_wifi_time_synced() turns true then. */
esp_err_t fos_wifi_sync_time(uint32_t timeout_ms);
/* Runs once, on lwIP's thread, when a sync the boot stopped waiting for
 * (a timeout of 0, or one that ran out) arrives: a frame that rendered
 * without the clock renders again with it. Set it before the sync starts. */
void fos_wifi_set_late_time_hook(void (*hook)(void));
bool fos_wifi_time_synced(void);
void fos_wifi_set_scan_only(bool enabled);

/* Join the stored network without waiting (a touch frame, main.c): the
 * station keeps trying, quickly and then every 30 s, for as long as it takes,
 * and never falls back to the portal. Called again with new credentials, it
 * leaves the network it is on for the new one. */
esp_err_t fos_wifi_start_background(void);
/* Runs (from a worker task) every time the station gets an address outside
 * the portal: the boot's online steps for a frame that did not wait. */
typedef void (*fos_wifi_online_cb)(void);
void fos_wifi_set_online_cb(fos_wifi_online_cb cb);
/* Runs on any change the frame settings show (joined, lost, a failure's
 * reason, a scan's start and end), from the event or scan task: set a bit,
 * nothing more. */
void fos_wifi_set_change_hook(void (*hook)(void));
/* Why the last attempt to join failed (WIFI_REASON_*), 0 when none has or the
 * station joined since; and what kind of failure that is. */
uint8_t fos_wifi_join_reason(void);
bool fos_wifi_join_reason_not_found(uint8_t reason);
bool fos_wifi_join_reason_auth(uint8_t reason);

/* The networks in range, for the frame settings: a scan in the background
 * (a joined station stays joined; one that is trying stops for it), its
 * results kept, one per name: the FOS_WIFI_SCAN_MAX strongest, by name
 * (fos_wifi_networks.h). */
esp_err_t fos_wifi_scan_start(void);
bool fos_wifi_scanning(void);
/* How long ago the last scan finished, -1 when none has. */
int64_t fos_wifi_scan_age_us(void);
int fos_wifi_scan_results(fos_wifi_network_t *out, int max);
