#include "fos_wifi.h"
#include "fos_wake.h"

#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/task.h"

#include "esp_attr.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_netif_sntp.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_wifi.h"
#include "lwip/sockets.h"

#include "fos_board.h"
#include "fos_config.h"
#include "fos_mem.h"
#include "fos_rtc.h"
#include "esp_timer.h"

static const char *TAG = "fos_wifi";

#define WIFI_CONNECTED_BIT BIT0
#define WIFI_FAILED_BIT BIT1
#define WIFI_LEFT_BIT BIT2 /* the station is off its network (fos_wifi_leave) */
#define WIFI_MAX_RETRIES 12
#define WIFI_LEAVE_WAIT_MS 200
#define WIFI_RETRY_LOG_INTERVAL 10

static EventGroupHandle_t s_events;
static fos_wifi_state_t s_state = FOS_WIFI_OFFLINE;
static char s_ip[16] = "";
static char s_ap_ssid[32] = "";
static int s_retries = 0;
static bool s_time_synced = false;
/* The boot went on without the clock (fos_wifi_sync_time): its first sync
 * runs s_late_time_hook. */
static volatile bool s_time_awaited = true;
static void (*s_late_time_hook)(void) = NULL;
static bool s_scan_only = false;
/* Joined in the background (fos_wifi_start_background): the boot never
 * waited, so there is no failure to report to it, and the station keeps
 * trying every WIFI_STA_RETRY_INTERVAL_MS once its quick retries are spent. */
static bool s_keep_trying = false;
static bool s_sta_started = false;
/* Why the station last failed to join while connecting (WIFI_REASON_*), 0
 * once it joins: the frame settings say "can't find" or "wrong password". */
static uint8_t s_join_reason = 0;
static void (*s_change_hook)(void) = NULL;
static fos_wifi_online_cb s_online_cb = NULL;
/* The scan the frame settings run (fos_wifi_scan_start). */
static volatile bool s_scanning = false;
static bool s_scanned = false;
static int64_t s_scanned_at_us = 0;
static fos_wifi_network_t *s_networks = NULL; /* FOS_WIFI_SCAN_MAX, from the first scan */
static int s_network_count = 0;
static portMUX_TYPE s_networks_lock = portMUX_INITIALIZER_UNLOCKED;
static bool s_portal_active = false;
static bool s_portal_sta_retry = false;
/* While the portal is up, the station side retries the stored network in
 * APSTA mode so a router that comes back is joined without a reboot. Each
 * retry is an all-channel scan that takes the soft-AP off the air, and an
 * immediate retry loop kept it off most of the time: a phone saw the
 * hotspot in one scan out of three and lost it mid-join (2026-09-04, E1002).
 * Space the retries out instead. A link that was up and went away gets the
 * same slow retries once its quick ones are spent: those last well under a
 * minute, a router restart takes longer, and a frame that stays awake used
 * to stay offline until it was rebooted. */
#define WIFI_STA_RETRY_INTERVAL_MS 30000
static esp_timer_handle_t s_sta_retry_timer = NULL;
/* When an established link went down (0 while it is up), and what the drops
 * of this boot looked like: the metrics line reports them, the only record
 * of a link that comes and goes. */
static uint32_t s_down_since_ms = 0;
static uint32_t s_drops = 0;
static uint8_t s_last_drop_reason = 0;
static uint32_t s_last_down_ms = 0;

/* The access point this frame joined last, kept across a deep sleep (RTC
 * memory): a wake joins it on its channel straight away instead of scanning
 * every channel for the strongest node first (below), which was 1.5 s or more
 * of every wake. One that does not answer is forgotten and the scan runs; a
 * link that drops later goes back to the scan too. */
typedef struct {
    uint32_t ssid_hash; /* 0: none */
    uint8_t bssid[6];
    uint8_t channel;
} last_ap_t;
RTC_DATA_ATTR static last_ap_t s_last_ap;
/* The station's configuration names s_last_ap (station_begin): undone at the
 * first disconnect. */
static bool s_fast_join = false;
/* That access point refused the first try and is asked once more. */
static bool s_fast_join_again = false;

static uint32_t ssid_hash(const char *ssid)
{
    uint32_t h = 2166136261u;
    for (const char *c = ssid; *c; c++) {
        h ^= (uint8_t)*c;
        h *= 16777619u;
    }
    return h ? h : 1;
}

static void station_config(wifi_config_t *wifi_config);
static void station_config_last_ap(wifi_config_t *wifi_config);


static void sta_retry_timer_cb(void *arg)
{
    (void)arg;
    if (s_scan_only) return;
    if (s_portal_active ? s_portal_sta_retry : s_state == FOS_WIFI_CONNECTING) {
        esp_wifi_connect();
    }
}

static void schedule_sta_retry(void)
{
    if (!s_sta_retry_timer) {
        const esp_timer_create_args_t args = {
            .callback = sta_retry_timer_cb,
            .name = "fos_sta_retry",
        };
        if (esp_timer_create(&args, &s_sta_retry_timer) != ESP_OK) {
            esp_wifi_connect();
            return;
        }
    }
    esp_timer_stop(s_sta_retry_timer);
    if (esp_timer_start_once(s_sta_retry_timer, (uint64_t)WIFI_STA_RETRY_INTERVAL_MS * 1000) != ESP_OK) {
        esp_wifi_connect();
    }
}
static volatile bool s_dns_hijack_run = false;
static fos_wifi_portal_exit_cb s_portal_exit_cb = NULL;
static bool s_portal_exit_pending = false;
static portMUX_TYPE s_portal_exit_lock = portMUX_INITIALIZER_UNLOCKED;
static esp_netif_t *s_sta_netif = NULL;
static esp_netif_t *s_ap_netif = NULL;

static const char *disconnect_reason_name(uint8_t reason)
{
    switch (reason) {
        case WIFI_REASON_BEACON_TIMEOUT:
            return "beacon_timeout";
        case WIFI_REASON_NO_AP_FOUND:
            return "no_ap_found";
        case WIFI_REASON_AUTH_FAIL:
            return "auth_fail";
        case WIFI_REASON_ASSOC_FAIL:
            return "assoc_fail";
        case WIFI_REASON_HANDSHAKE_TIMEOUT:
            return "handshake_timeout";
        case WIFI_REASON_NO_AP_FOUND_W_COMPATIBLE_SECURITY:
            return "no_ap_found_with_compatible_security";
        case WIFI_REASON_NO_AP_FOUND_IN_AUTHMODE_THRESHOLD:
            return "no_ap_found_in_authmode_threshold";
        case WIFI_REASON_NO_AP_FOUND_IN_RSSI_THRESHOLD:
            return "no_ap_found_in_rssi_threshold";
        default:
            return "unknown";
    }
}

/* The board's cap on what the radio sends at (fos_board_extras_t's
 * wifi_max_dbm), set once the radio is started and before it associates:
 * a cap set after the connect lets the association go out at full power. */
static void cap_tx_power(void)
{
    const fos_board_extras_t *extras = fos_board_extras(fos_config()->hardware_preset);
    if (!extras || extras->wifi_max_dbm <= 0) return;
    esp_err_t err = esp_wifi_set_max_tx_power((int8_t)(extras->wifi_max_dbm * 4)); /* quarter dBm */
    if (err != ESP_OK) ESP_LOGW(TAG, "wifi tx power cap %d dBm: %s", extras->wifi_max_dbm, esp_err_to_name(err));
}

static void configure_wifi_country(void)
{
    /*
     * ESP-IDF defaults to "01" world-safe mode (channels 1-11). Many EU
     * networks use channels 12/13, which otherwise surfaces as NO_AP_FOUND.
     */
    const wifi_country_t country = {
        .cc = "01",
        .schan = 1,
        .nchan = 13,
        .max_tx_power = 20,
        .policy = WIFI_COUNTRY_POLICY_MANUAL,
    };
    esp_err_t err = esp_wifi_set_country(&country);
    if (err == ESP_OK) {
        ESP_LOGI(TAG, "wifi 2.4GHz channels set to 1-13");
    } else {
        ESP_LOGW(TAG, "failed to set wifi country/channel range: %s", esp_err_to_name(err));
    }
}

static void apply_hostname(esp_netif_t *netif)
{
    const char *hostname = fos_config()->hostname;
    if (!hostname[0]) {
        return;
    }
    esp_err_t err = esp_netif_set_hostname(netif, hostname);
    if (err == ESP_OK) {
        ESP_LOGI(TAG, "hostname set to %s", hostname);
    } else {
        ESP_LOGW(TAG, "failed to set hostname %s: %s", hostname, esp_err_to_name(err));
    }
}

/* The station joins at 20 MHz whatever the AP offers. A frame needs a few
 * KB/s, and a 40 MHz channel in 2.4 GHz only adds risk: it spans most of the
 * band, so it shares air with every neighbouring network, and the wider
 * receiver is about 3 dB less sensitive at the same rate. The IDF default
 * takes 40 MHz when the AP has it: frame 70 (reTerminal E1004) joined its
 * UniFi AP at 40 MHz on channel 11 and lost gallery downloads to AP-side
 * drops (reason 34, missing ACKs) and to downloads that stalled while still
 * associated, while the Raspberry Pi frames on the same AP join at 20 MHz
 * (2026-10-22). Called between esp_wifi_set_config and esp_wifi_start. */
static void apply_station_bandwidth(void)
{
    esp_err_t err = esp_wifi_set_bandwidth(WIFI_IF_STA, WIFI_BW20);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "failed to set the station to 20 MHz: %s", esp_err_to_name(err));
    }
}

static void disable_power_save(void)
{
    esp_err_t err = esp_wifi_set_ps(WIFI_PS_NONE);
    if (err == ESP_OK) {
        ESP_LOGI(TAG, "wifi power save disabled");
    } else {
        ESP_LOGW(TAG, "failed to disable wifi power save: %s", esp_err_to_name(err));
    }
}

/* Station power policy. A frame that deep-sleeps between renders is a
 * battery frame first and a low-latency HTTP server second: with modem
 * sleep off the radio listens continuously (~80-100 mA on an S3) for the
 * whole 60-120 s a render + Spectra-6 refresh keeps it awake, which is most
 * of the energy such a wake costs. WIFI_PS_MIN_MODEM keeps it in the AP's
 * DTIM cadence instead (~20 mA idle) and costs a little throughput and a
 * few ms of latency — the right trade while the CPU spends 20 s dithering
 * and 30 s waiting on BUSY. A stay-connected frame on USB keeps the old
 * behaviour: its local HTTP API and the workspace's live preview want the
 * latency. On its cell it listens like a sleeper: awake around the clock, the
 * open receiver was most of what it drew (docs/idle-power.md). */
static bool s_on_battery = false;

static void apply_power_save_policy(void)
{
    const fos_config_t *config = fos_config();
    if (!fos_wake_radio_rests(config->deep_sleep || config->deep_sleep_on_battery, s_on_battery)) {
        disable_power_save();
        return;
    }
    esp_err_t err = esp_wifi_set_ps(WIFI_PS_MIN_MODEM);
    if (err == ESP_OK) {
        ESP_LOGI(TAG, "wifi modem sleep enabled");
    } else {
        ESP_LOGW(TAG, "failed to enable wifi modem sleep: %s", esp_err_to_name(err));
    }
}

void fos_wifi_set_on_battery(bool on_battery)
{
    if (on_battery == s_on_battery) return;
    s_on_battery = on_battery;
    /* Before the station is up its start applies it. */
    if (s_state == FOS_WIFI_CONNECTED) apply_power_save_policy();
}

static void portal_exit_task(void *arg);

static void changed(void)
{
    if (s_change_hook) s_change_hook();
}

static void online_task(void *arg)
{
    (void)arg;
    fos_wifi_online_cb cb = s_online_cb;
    if (cb) cb();
    vTaskDelete(NULL);
}

static void wifi_event_handler(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        cap_tx_power();
        if (!s_scan_only) {
            esp_wifi_connect();
        }
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_CONNECTED) {
        const wifi_event_sta_connected_t *event = (const wifi_event_sta_connected_t *)data;
        if (event && !s_portal_active) {
            memcpy(s_last_ap.bssid, event->bssid, sizeof(s_last_ap.bssid));
            s_last_ap.channel = event->channel;
            s_last_ap.ssid_hash = ssid_hash(fos_config()->wifi_ssid);
        }
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        wifi_event_sta_disconnected_t *event = (wifi_event_sta_disconnected_t *)data;
        uint8_t reason = event ? event->reason : 0;
        xEventGroupSetBits(s_events, WIFI_LEFT_BIT);
        if (s_fast_join && s_state == FOS_WIFI_CONNECTING && !s_fast_join_again &&
            fos_wake_same_ap_again(reason)) {
            /* It refused, as one does that still holds this frame's link from
             * before the sleep (fos_wifi_leave did not reach it). It is asked
             * once more before the scan of every channel, which is 2 s.
             * Setting the configuration takes it off the driver's list of
             * access points that failed. */
            s_fast_join_again = true;
            wifi_config_t same;
            station_config_last_ap(&same);
            esp_wifi_set_config(WIFI_IF_STA, &same);
        } else if (s_fast_join) {
            /* The last access point did not answer, or the link it gave went
             * down: every retry from here scans for the strongest node. */
            s_fast_join = false;
            memset(&s_last_ap, 0, sizeof(s_last_ap));
            wifi_config_t full;
            station_config(&full);
            esp_wifi_set_config(WIFI_IF_STA, &full);
        }
        s_ip[0] = '\0';
        bool portal_retry = s_portal_active && s_portal_sta_retry && !s_scan_only;
        if (s_state == FOS_WIFI_CONNECTING && !s_scan_only && reason != s_join_reason) {
            s_join_reason = reason;
            changed();
        }
        if (s_state == FOS_WIFI_CONNECTING && s_scan_only) {
            /* A scan took the station off its network: the scanner joins
             * again when it is done, and a retry here would race it. */
        } else if (s_state == FOS_WIFI_CONNECTING && s_retries++ < WIFI_MAX_RETRIES) {
            ESP_LOGW(TAG, "disconnected reason=%u (%s), retry %d/%d",
                     (unsigned)reason, disconnect_reason_name(reason), s_retries, WIFI_MAX_RETRIES);
            esp_wifi_connect();
        } else if (portal_retry || (s_state == FOS_WIFI_CONNECTING && (s_down_since_ms != 0 || s_keep_trying))) {
            if (portal_retry) {
                s_state = FOS_WIFI_PORTAL;
                strlcpy(s_ip, "192.168.4.1", sizeof(s_ip));
                s_retries++;
                if (s_retries == 1 || (s_retries % WIFI_RETRY_LOG_INTERVAL) == 0) {
                    ESP_LOGW(TAG, "portal STA disconnected reason=%u (%s), background retry #%d in %d s",
                             (unsigned)reason, disconnect_reason_name(reason), s_retries,
                             WIFI_STA_RETRY_INTERVAL_MS / 1000);
                }
            }
            schedule_sta_retry();
        } else if (s_state == FOS_WIFI_CONNECTING) {
            xEventGroupSetBits(s_events, WIFI_FAILED_BIT);
        } else if (s_state == FOS_WIFI_CONNECTED) {
            /* A scan-initiated disconnect must not race the scan with an
             * immediate reconnect ("STA is connecting, scan not allowed");
             * the scanner reconnects when it is done. */
            if (s_scan_only) {
                s_state = s_portal_active ? FOS_WIFI_PORTAL : FOS_WIFI_CONNECTING;
                s_retries = 0;
            } else {
                ESP_LOGW(TAG, "connection lost reason=%u (%s), reconnecting",
                         (unsigned)reason, disconnect_reason_name(reason));
                s_drops++;
                s_last_drop_reason = reason;
                s_down_since_ms = esp_log_timestamp();
                s_state = s_portal_active ? FOS_WIFI_PORTAL : FOS_WIFI_CONNECTING;
                s_retries = 0;
                esp_wifi_connect();
                changed();
            }
        }
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *event = (ip_event_got_ip_t *)data;
        snprintf(s_ip, sizeof(s_ip), IPSTR, IP2STR(&event->ip_info.ip));
        s_retries = 0;
        s_state = FOS_WIFI_CONNECTED;
        if (s_down_since_ms != 0) {
            s_last_down_ms = esp_log_timestamp() - s_down_since_ms;
            s_down_since_ms = 0;
        }
        s_join_reason = 0;
        ESP_LOGI(TAG, "got ip %s", s_ip);
        xEventGroupSetBits(s_events, WIFI_CONNECTED_BIT);
        changed();
        /* What follows an address (httpd, SNTP, the boot's online steps)
         * wants a real stack, not the event task's. */
        if (s_online_cb && !s_portal_active &&
            xTaskCreate(online_task, "fos_online", 6144, NULL, 5, NULL) != pdPASS) {
            ESP_LOGW(TAG, "online task failed to start");
        }
        if (s_portal_active) {
            /* The stored network answered after all: the open AP has no job
             * left and must not stay in radio range as a second front door.
             * Cleared here so a later disconnect follows the plain station
             * path; the teardown itself needs a real stack (httpd restart,
             * SNTP wait in the callback), not the event task's. */
            s_portal_active = false;
            s_portal_sta_retry = false;
            if (s_sta_retry_timer) esp_timer_stop(s_sta_retry_timer);
            if (xTaskCreate(portal_exit_task, "fos_portal_exit", 6144, NULL, 5, NULL) != pdPASS) {
                ESP_LOGW(TAG, "portal teardown task failed to start");
            }
        }
    }
}

esp_err_t fos_wifi_init(void)
{
    s_events = xEventGroupCreate();
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));
    /* The driver mirrors every setting it is given (~45 `nvs.net80211` items:
     * ap.*, sta.*, PMK cache) into NVS, next to the copy FrameOS already
     * keeps in its own namespace and re-applies below on every boot. On the
     * 16 KB NVS of the 4 MB / 8 MB layouts that mirror plus a backend TLS
     * certificate and key (~2.9 KB of PEM) filled the partition: the driver
     * logged `wifi_nvs_set fail ... ret=4357` (ESP_ERR_NVS_NOT_ENOUGH_SPACE),
     * `wifi <ssid>` no longer persisted, and the PHY calibration store failed
     * (4 MB C3, 2026-09-05). RAM storage drops the mirror; the credentials
     * FrameOS stores are the only copy, as they always effectively were. */
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    configure_wifi_country();
    ESP_ERROR_CHECK(esp_event_handler_instance_register(WIFI_EVENT, ESP_EVENT_ANY_ID,
                                                        &wifi_event_handler, NULL, NULL));
    ESP_ERROR_CHECK(esp_event_handler_instance_register(IP_EVENT, IP_EVENT_STA_GOT_IP,
                                                        &wifi_event_handler, NULL, NULL));
    return ESP_OK;
}

/* The station's configuration from the stored credentials. */
static void station_config(wifi_config_t *wifi_config)
{
    fos_config_t *config = fos_config();
    memset(wifi_config, 0, sizeof(*wifi_config));
    strlcpy((char *)wifi_config->sta.ssid, config->wifi_ssid, sizeof(wifi_config->sta.ssid));
    strlcpy((char *)wifi_config->sta.password, config->wifi_pass, sizeof(wifi_config->sta.password));
    /* WPA2 at the least: a WPA/WPA2 mixed AP still offers WPA2 and WPA3 sits
     * above the threshold, so both join; a WPA1-only (TKIP) network is
     * refused and logs no_ap_found_in_authmode_threshold. */
    wifi_config->sta.threshold.authmode = config->wifi_pass[0] ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
    wifi_config->sta.sae_pwe_h2e = WPA3_SAE_PWE_BOTH;
    /* Mesh networks broadcast the SSID from several nodes; the default fast
     * scan joins the first one heard, which can be a distant node that then
     * drops the link with low-ack disconnects (reason 34). Scan everything
     * and join the strongest BSSID instead. */
    wifi_config->sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
    wifi_config->sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
}

/* The same, for the access point joined last alone. */
static void station_config_last_ap(wifi_config_t *wifi_config)
{
    station_config(wifi_config);
    wifi_config->sta.scan_method = WIFI_FAST_SCAN;
    wifi_config->sta.channel = s_last_ap.channel;
    wifi_config->sta.bssid_set = true;
    memcpy(wifi_config->sta.bssid, s_last_ap.bssid, sizeof(wifi_config->sta.bssid));
}

void fos_wifi_leave(void)
{
    if (!s_sta_started) return;
    /* No state the disconnect's event would retry from, and s_last_ap stays
     * for the wake: it is this frame that leaves. */
    bool joined = s_state == FOS_WIFI_CONNECTED;
    s_fast_join = false;
    s_state = FOS_WIFI_OFFLINE;
    if (s_sta_retry_timer) esp_timer_stop(s_sta_retry_timer);
    xEventGroupClearBits(s_events, WIFI_LEFT_BIT);
    if (joined && esp_wifi_disconnect() == ESP_OK) {
        xEventGroupWaitBits(s_events, WIFI_LEFT_BIT, pdFALSE, pdFALSE, pdMS_TO_TICKS(WIFI_LEAVE_WAIT_MS));
    }
    esp_wifi_stop();
}

static void ensure_sta_netif(void)
{
    if (!s_sta_netif) {
        s_sta_netif = esp_netif_create_default_wifi_sta();
        apply_hostname(s_sta_netif);
    }
}

/* The station on to the stored network: started the first time, moved
 * over (off the old network, on to the new) after that. */
static esp_err_t station_begin(void)
{
    fos_config_t *config = fos_config();
    if (!config->wifi_ssid[0]) {
        return ESP_ERR_INVALID_STATE;
    }
    ensure_sta_netif();
    wifi_config_t wifi_config;
    station_config(&wifi_config);
    s_fast_join = !s_sta_started && esp_reset_reason() == ESP_RST_DEEPSLEEP && s_last_ap.channel != 0 &&
                  s_last_ap.ssid_hash == ssid_hash(config->wifi_ssid);
    s_fast_join_again = false;
    if (s_fast_join) station_config_last_ap(&wifi_config);
    if (s_sta_retry_timer) esp_timer_stop(s_sta_retry_timer);
    s_state = FOS_WIFI_CONNECTING;
    s_retries = 0;
    s_join_reason = 0;
    s_portal_active = false;
    s_portal_sta_retry = false;
    s_down_since_ms = 0;
    xEventGroupClearBits(s_events, WIFI_CONNECTED_BIT | WIFI_FAILED_BIT);
    esp_err_t err;
    if (s_sta_started) {
        /* The disconnect this causes is a retry with the new credentials. */
        esp_wifi_disconnect();
        err = esp_wifi_set_config(WIFI_IF_STA, &wifi_config);
        if (err == ESP_OK) err = esp_wifi_connect();
    } else {
        err = esp_wifi_set_mode(WIFI_MODE_STA);
        if (err == ESP_OK) err = esp_wifi_set_config(WIFI_IF_STA, &wifi_config);
        if (err == ESP_OK) {
            apply_station_bandwidth();
            err = esp_wifi_start(); /* STA_START joins */
        }
        if (err == ESP_OK) {
            s_sta_started = true;
            apply_power_save_policy();
        }
    }
    ESP_LOGI(TAG, "connecting to \"%s\"", config->wifi_ssid);
    changed();
    return err;
}

esp_err_t fos_wifi_connect(uint32_t timeout_ms)
{
    esp_err_t err = station_begin();
    if (err != ESP_OK) return err;
    EventBits_t bits = xEventGroupWaitBits(s_events, WIFI_CONNECTED_BIT | WIFI_FAILED_BIT,
                                           pdFALSE, pdFALSE, pdMS_TO_TICKS(timeout_ms));
    if (bits & WIFI_CONNECTED_BIT) {
        return ESP_OK;
    }
    s_state = FOS_WIFI_OFFLINE;
    ESP_LOGW(TAG, "failed to connect to \"%s\"", fos_config()->wifi_ssid);
    return ESP_FAIL;
}

esp_err_t fos_wifi_start_background(void)
{
    s_keep_trying = true;
    return station_begin();
}

void fos_wifi_set_change_hook(void (*hook)(void)) { s_change_hook = hook; }
void fos_wifi_set_online_cb(fos_wifi_online_cb cb) { s_online_cb = cb; }
uint8_t fos_wifi_join_reason(void) { return s_join_reason; }

bool fos_wifi_join_reason_not_found(uint8_t reason)
{
    return reason == WIFI_REASON_NO_AP_FOUND || reason == WIFI_REASON_NO_AP_FOUND_W_COMPATIBLE_SECURITY ||
           reason == WIFI_REASON_NO_AP_FOUND_IN_AUTHMODE_THRESHOLD ||
           reason == WIFI_REASON_NO_AP_FOUND_IN_RSSI_THRESHOLD;
}

bool fos_wifi_join_reason_auth(uint8_t reason)
{
    return reason == WIFI_REASON_AUTH_FAIL || reason == WIFI_REASON_HANDSHAKE_TIMEOUT ||
           reason == WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT || reason == WIFI_REASON_802_1X_AUTH_FAILED;
}

/* --- the scan the frame settings and the setup hotspot run --- */

static void scan_task(void *arg)
{
    (void)arg;
    wifi_mode_t mode = WIFI_MODE_NULL;
    esp_err_t err = esp_wifi_get_mode(&mode);
    bool joined = s_state == FOS_WIFI_CONNECTED;
    /* A station that is trying to join cannot scan ("STA is connecting"):
     * take it off for the scan and back on after, retries held meanwhile. A
     * joined one scans where it is, between its beacons. */
    s_scan_only = true;
    if (err == ESP_OK && mode == WIFI_MODE_AP) {
        err = esp_wifi_set_mode(WIFI_MODE_APSTA);
    } else if (err == ESP_OK && !s_sta_started && !s_portal_active) {
        /* No network stored yet: the radio was never started. */
        ensure_sta_netif();
        err = esp_wifi_set_mode(WIFI_MODE_STA);
        if (err == ESP_OK) err = esp_wifi_start();
        if (err == ESP_OK) s_sta_started = true;
    }
    if (err == ESP_OK && !joined) {
        esp_wifi_disconnect();
        vTaskDelay(pdMS_TO_TICKS(200));
    }
    wifi_scan_config_t scan_config = { .show_hidden = false };
    if (err == ESP_OK) err = esp_wifi_scan_start(&scan_config, true);
    s_scan_only = false;
    uint16_t total = 0;
    wifi_ap_record_t *records = NULL;
    uint16_t count = 0;
    if (err == ESP_OK) {
        esp_wifi_scan_get_ap_num(&total);
        /* A name can have many access points: more records than names kept. */
        count = total > FOS_WIFI_SCAN_MAX * 2 ? FOS_WIFI_SCAN_MAX * 2 : total;
        records = fos_big_malloc((count ? count : 1) * sizeof(*records));
        if (records == NULL) {
            esp_wifi_clear_ap_list();
            err = ESP_ERR_NO_MEM;
        } else {
            err = esp_wifi_scan_get_ap_records(&count, records);
        }
    }
    /* Back on to the network, the one it left for the scan or one it lost
     * during it (scan_only held that reconnect too), and the one the setup
     * hotspot keeps trying. */
    if (fos_config()->wifi_ssid[0] && s_state != FOS_WIFI_CONNECTED && (!s_portal_active || s_portal_sta_retry)) {
        if (!s_portal_active) s_state = FOS_WIFI_CONNECTING;
        s_retries = 0;
        esp_wifi_connect();
    }
    fos_wifi_network_t *found = err == ESP_OK ? fos_big_malloc(FOS_WIFI_SCAN_MAX * sizeof(*found)) : NULL;
    if (err == ESP_OK && found == NULL) err = ESP_ERR_NO_MEM;
    if (err == ESP_OK) {
        int n = 0;
        /* One option per name, nameless ones left out. The driver hands the
         * records over strongest first, so a name's first record is its best
         * and the first names are the ones to keep; the kept ones are then
         * put by name, the order a list of them is read in. */
        for (uint16_t i = 0; i < count && n < FOS_WIFI_SCAN_MAX; i++) {
            const char *ssid = (const char *)records[i].ssid;
            bool seen = !ssid[0];
            for (int j = 0; j < n && !seen; j++) seen = strcmp(found[j].ssid, ssid) == 0;
            if (seen) continue;
            strlcpy(found[n].ssid, ssid, sizeof(found[n].ssid));
            found[n].rssi = records[i].rssi;
            n++;
        }
        fos_wifi_networks_sort(found, n);
        taskENTER_CRITICAL(&s_networks_lock);
        fos_wifi_network_t *old = s_networks;
        s_networks = found;
        s_network_count = n;
        taskEXIT_CRITICAL(&s_networks_lock);
        free(old);
        s_scanned = true;
        s_scanned_at_us = esp_timer_get_time();
        ESP_LOGI(TAG, "scan: %u access points, %d networks", (unsigned)total, n);
    } else {
        ESP_LOGW(TAG, "scan failed: %s", esp_err_to_name(err));
    }
    free(records);
    s_scanning = false;
    changed();
    vTaskDelete(NULL);
}

esp_err_t fos_wifi_scan_start(void)
{
    if (s_scanning) return ESP_OK;
    s_scanning = true;
    changed();
    if (xTaskCreate(scan_task, "fos_scan", 4096, NULL, 4, NULL) != pdPASS) {
        s_scanning = false;
        return ESP_ERR_NO_MEM;
    }
    return ESP_OK;
}

bool fos_wifi_scanning(void) { return s_scanning; }

int64_t fos_wifi_scan_age_us(void)
{
    return s_scanned ? esp_timer_get_time() - s_scanned_at_us : -1;
}

int fos_wifi_scan_results(fos_wifi_network_t *out, int max)
{
    taskENTER_CRITICAL(&s_networks_lock);
    int n = s_network_count < max ? s_network_count : max;
    if (n > 0) memcpy(out, s_networks, sizeof(out[0]) * (size_t)n);
    taskEXIT_CRITICAL(&s_networks_lock);
    return n;
}

/* --- captive portal DNS hijack: answer every A query with our AP address --- */

static void dns_hijack_task(void *arg)
{
    int sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    struct sockaddr_in addr = {
        .sin_family = AF_INET,
        .sin_port = htons(53),
        .sin_addr.s_addr = htonl(INADDR_ANY),
    };
    if (sock < 0 || bind(sock, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        ESP_LOGE(TAG, "dns hijack: socket/bind failed");
        if (sock >= 0) close(sock);
        vTaskDelete(NULL);
        return;
    }
    /* Wake every half second so the loop notices the portal going away. */
    struct timeval poll = { .tv_sec = 0, .tv_usec = 500000 };
    setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &poll, sizeof(poll));
    ESP_LOGI(TAG, "dns hijack listening on :53");

    uint8_t buf[512];
    while (s_dns_hijack_run) {
        struct sockaddr_in source;
        socklen_t source_len = sizeof(source);
        int len = recvfrom(sock, buf, sizeof(buf) - 16, 0, (struct sockaddr *)&source, &source_len);
        if (len < 12) continue;

        /* QR=1, AA=1, RCODE=0; copy the question, append one A record -> 192.168.4.1 */
        buf[2] = 0x84;
        buf[3] = 0x00;
        buf[6] = 0x00; buf[7] = 0x01; /* ANCOUNT=1 */
        buf[8] = buf[9] = buf[10] = buf[11] = 0;

        /* find end of QNAME (skip labels) to keep only the first question */
        int qend = 12;
        while (qend < len && buf[qend] != 0) qend += buf[qend] + 1;
        qend += 5; /* null + QTYPE + QCLASS */
        if (qend > len) continue;

        int pos = qend;
        buf[pos++] = 0xC0; buf[pos++] = 0x0C;             /* name: pointer to question */
        buf[pos++] = 0x00; buf[pos++] = 0x01;             /* type A */
        buf[pos++] = 0x00; buf[pos++] = 0x01;             /* class IN */
        buf[pos++] = 0; buf[pos++] = 0; buf[pos++] = 0; buf[pos++] = 30; /* TTL 30s */
        buf[pos++] = 0x00; buf[pos++] = 0x04;             /* RDLENGTH */
        buf[pos++] = 192; buf[pos++] = 168; buf[pos++] = 4; buf[pos++] = 1;
        sendto(sock, buf, pos, 0, (struct sockaddr *)&source, source_len);
    }
    close(sock);
    ESP_LOGI(TAG, "dns hijack stopped");
    vTaskDelete(NULL);
}

/* Station recovered while the portal was up: drop the AP (APSTA -> STA keeps
 * the station associated), stop answering DNS for it, put the modem back on
 * the frame's power policy, then hand over to whoever registered for it. */
static void portal_exit_task(void *arg)
{
    s_dns_hijack_run = false;
    esp_err_t err = esp_wifi_set_mode(WIFI_MODE_STA);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "failed to stop the portal AP: %s", esp_err_to_name(err));
    }
    apply_power_save_policy();
    ESP_LOGI(TAG, "station recovered (%s); provisioning portal %s stopped", s_ip, s_ap_ssid);

    fos_wifi_portal_exit_cb cb;
    taskENTER_CRITICAL(&s_portal_exit_lock);
    cb = s_portal_exit_cb;
    if (!cb) s_portal_exit_pending = true;
    taskEXIT_CRITICAL(&s_portal_exit_lock);
    if (cb) cb();
    vTaskDelete(NULL);
}

void fos_wifi_set_portal_exit_cb(fos_wifi_portal_exit_cb cb)
{
    bool run_now;
    taskENTER_CRITICAL(&s_portal_exit_lock);
    s_portal_exit_cb = cb;
    run_now = cb != NULL && s_portal_exit_pending;
    if (run_now) s_portal_exit_pending = false;
    taskEXIT_CRITICAL(&s_portal_exit_lock);
    if (run_now) cb();
}

/* Readable and unambiguous on a small e-paper panel: no 0/O, 1/l/I. 31
 * symbols, so bytes >= 248 (= 8 * 31) are rejected rather than folded, which
 * would make the first few symbols likelier — this is a WPA2 passphrase. */
static const char AP_PSK_ALPHABET[] = "abcdefghjkmnpqrstuvwxyz23456789";
#define AP_PSK_LENGTH 10

const char *fos_wifi_ap_psk(void)
{
    fos_config_t *config = fos_config();
    if (config->ap_psk[0]) return config->ap_psk;
    size_t n = 0;
    while (n < AP_PSK_LENGTH) {
        uint32_t word = esp_random();
        for (int i = 0; i < 4 && n < AP_PSK_LENGTH; i++) {
            uint8_t byte = (uint8_t)(word >> (8 * i));
            if (byte >= 248) continue;
            config->ap_psk[n++] = AP_PSK_ALPHABET[byte % (sizeof(AP_PSK_ALPHABET) - 1)];
        }
    }
    config->ap_psk[n] = '\0';
    esp_err_t err = fos_config_save();
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "portal passphrase minted but not saved: %s (it changes on the next boot)",
                 esp_err_to_name(err));
    }
    return config->ap_psk;
}

bool fos_wifi_addr_is_portal_ap(uint32_t local_addr)
{
    if (local_addr == 0 || !s_ap_netif || !esp_netif_is_netif_up(s_ap_netif)) return false;
    esp_netif_ip_info_t ap = {0};
    if (esp_netif_get_ip_info(s_ap_netif, &ap) != ESP_OK || ap.ip.addr != local_addr) return false;
    if (s_sta_netif) {
        esp_netif_ip_info_t sta = {0};
        if (esp_netif_get_ip_info(s_sta_netif, &sta) == ESP_OK && sta.ip.addr == local_addr) return false;
    }
    return true;
}

esp_err_t fos_wifi_start_portal(void)
{
    if (!s_ap_netif) {
        s_ap_netif = esp_netif_create_default_wifi_ap();
    }
    uint8_t mac[6];
    esp_read_mac(mac, ESP_MAC_WIFI_SOFTAP);
    snprintf(s_ap_ssid, sizeof(s_ap_ssid), "FrameOS-%02X%02X", mac[4], mac[5]);
    const char *psk = fos_wifi_ap_psk();

    wifi_config_t ap_config = {
        .ap = {
            .channel = 1,
            .max_connection = 4,
            .authmode = WIFI_AUTH_WPA2_PSK,
            .pmf_cfg = { .required = false },
        },
    };
    strlcpy((char *)ap_config.ap.ssid, s_ap_ssid, sizeof(ap_config.ap.ssid));
    ap_config.ap.ssid_len = strlen(s_ap_ssid);
    strlcpy((char *)ap_config.ap.password, psk, sizeof(ap_config.ap.password));

    bool keep_sta_retrying = fos_config_wifi_ready();
    ESP_ERROR_CHECK(esp_wifi_set_mode(keep_sta_retrying ? WIFI_MODE_APSTA : WIFI_MODE_AP));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_AP, &ap_config));
    if (keep_sta_retrying) apply_station_bandwidth();
    ESP_ERROR_CHECK(esp_wifi_start());
    cap_tx_power();
    disable_power_save();
    s_portal_active = true;
    s_portal_sta_retry = keep_sta_retrying;
    s_state = FOS_WIFI_PORTAL;
    strlcpy(s_ip, "192.168.4.1", sizeof(s_ip));
    if (keep_sta_retrying) {
        s_retries = 0;
        esp_err_t err = esp_wifi_connect();
        if (err == ESP_OK) {
            ESP_LOGI(TAG, "provisioning portal up; station will keep retrying \"%s\" in APSTA mode",
                     fos_config()->wifi_ssid);
        } else {
            ESP_LOGW(TAG, "failed to start portal station retry: %s", esp_err_to_name(err));
        }
    }
    s_dns_hijack_run = true;
    xTaskCreate(dns_hijack_task, "fos_dns", 3072, NULL, 5, NULL);
    /* The networks in range, for the setup page: now, before a phone is on
     * the hotspot, whose radio leaves its channel for the scan. */
    fos_wifi_scan_start();
    ESP_LOGI(TAG, "provisioning portal up: ssid=%s ip=%s", s_ap_ssid, s_ip);
    return ESP_OK;
}

fos_wifi_state_t fos_wifi_state(void) { return s_state; }
const char *fos_wifi_ip(void) { return s_ip; }
const char *fos_wifi_ap_ssid(void) { return s_ap_ssid; }

int fos_wifi_rssi(void)
{
    wifi_ap_record_t ap;
    if (s_state == FOS_WIFI_CONNECTED && esp_wifi_sta_get_ap_info(&ap) == ESP_OK) {
        return ap.rssi;
    }
    return 0;
}

void fos_wifi_drop_stats(uint32_t *drops, uint8_t *last_reason, uint32_t *last_down_ms)
{
    *drops = s_drops;
    *last_reason = s_last_drop_reason;
    *last_down_ms = s_last_down_ms;
}

/* SNTP keeps polling in the background after the boot-time wait; a pool
 * that answered late used to leave s_time_synced false for the whole boot —
 * hub-stamped logs, no wake-check schedule, no wall-clock alignment — even
 * though the clock had long been set (12 h of it on an awake E1004). */
static void on_sntp_synced(struct timeval *tv)
{
    (void)tv;
    bool late = !s_time_synced && !s_time_awaited;
    s_time_synced = true;
    /* Sets an event bit and nothing more (main.c's action_render_now). */
    if (late && s_late_time_hook) s_late_time_hook();
    /* A board with a battery-backed clock (fos_rtc.c) gets the corrected time
     * written back on the next render pass, so the next cold boot starts
     * right. Not from here: this is lwIP's thread, and an I2C write on it
     * froze the E1002 (2026-10-25). */
    fos_rtc_mark_dirty();
}

void fos_wifi_set_late_time_hook(void (*hook)(void)) { s_late_time_hook = hook; }

esp_err_t fos_wifi_sync_time(uint32_t timeout_ms)
{
    /* Not waiting: a sync from here on is a late one. Before the init, so
     * that one answering at once counts too. */
    s_time_awaited = timeout_ms > 0;
    esp_sntp_config_t config = ESP_NETIF_SNTP_DEFAULT_CONFIG("pool.ntp.org");
    config.sync_cb = on_sntp_synced;
    esp_err_t err = esp_netif_sntp_init(&config);
    if (err != ESP_OK) return err;
    /* The chip's clock counts on through a deep sleep and through a restart
     * (esp_restart, a panic), so it is the one set before, off by the RTC oscillator's
     * drift over one sleep at most (the sleep timer that woke us ran on that
     * same oscillator, so the wake-check bookkeeping, s_next_render_due, agrees
     * with it either way). A power-on starts it in 1970, unless the board's
     * own RTC set it (fos_rtc.c, good to a second). A clock that is set never
     * holds the boot for a round trip to the pool: SNTP corrects it in the
     * background while the render already runs. Only deep sleep and the board's
     * RTC used to count, so an e-paper board without one waited at every
     * restart and every update, up to the full timeout when the pool was slow
     * (the CrowPanel 5.79" came back in 17 s for 8, 2026-12-14). */
    time_t kept = time(NULL);
    if (kept > 1000000000) {
        s_time_synced = true;
        ESP_LOGI(TAG, "clock kept: %s", ctime(&kept));
        return ESP_OK;
    }
    if (timeout_ms == 0) {
        ESP_LOGI(TAG, "SNTP sync started; the boot goes on without the clock");
        return ESP_OK;
    }
    err = esp_netif_sntp_sync_wait(pdMS_TO_TICKS(timeout_ms));
    if (err == ESP_OK) {
        s_time_synced = true;
        time_t now = time(NULL);
        ESP_LOGI(TAG, "time synced: %s", ctime(&now));
    } else {
        s_time_awaited = false;
        ESP_LOGW(TAG, "SNTP sync timed out");
    }
    return err;
}

bool fos_wifi_time_synced(void) { return s_time_synced; }

void fos_wifi_set_scan_only(bool enabled) { s_scan_only = enabled; }
