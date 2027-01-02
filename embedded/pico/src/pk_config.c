#include "pk_config.h"

#include <stddef.h>
#include <string.h>

#include "hardware/flash.h"
#include "hardware/sync.h"
#include "pico/stdlib.h"

#include "pk_cloud_store.h"
#include "pk_flash_layout.h"

#define PK_CONFIG_MAGIC 0x504B4346u // "PKCF"
#define PK_CONFIG_VERSION 3u        // v2: + deep_sleep; v3: + everything after it
#define PK_CONFIG_VERSION_2 2u

typedef struct {
    uint32_t magic;
    uint32_t version;
    pk_config_t config;
    uint32_t crc;
} pk_config_blob_t;

// The v2 layout, kept so a board provisioned by the first Pico firmware
// keeps its Wi-Fi and backend through the update. It is a strict prefix of
// today's struct.
typedef struct {
    char wifi_ssid[PK_STR_LEN];
    char wifi_pass[PK_STR_LEN];
    char backend_url[PK_URL_LEN];
    char api_key[PK_STR_LEN];
    uint32_t frame_id;
    char panel[PK_STR_LEN];
    char hardware_preset[PK_STR_LEN];
    pk_pins_t pins;
    uint32_t unused_interval_seconds;
    uint8_t deep_sleep;
} pk_config_v2_t;

typedef struct {
    uint32_t magic;
    uint32_t version;
    pk_config_v2_t config;
    uint32_t crc;
} pk_config_blob_v2_t;

static pk_config_t s_config;

static uint32_t crc32_of(const void *data, size_t len)
{
    // Small bitwise CRC32 (poly 0xEDB88320); config writes are rare and the
    // blob is under a kilobyte, speed is irrelevant.
    const uint8_t *bytes = data;
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; i++) {
        crc ^= bytes[i];
        for (int bit = 0; bit < 8; bit++) {
            crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
        }
    }
    return ~crc;
}

pk_config_t *pk_config(void)
{
    return &s_config;
}

static void terminate_strings(pk_config_t *config)
{
    // Whatever flash held, every string the firmware reads ends.
    config->wifi_ssid[sizeof(config->wifi_ssid) - 1] = '\0';
    config->wifi_pass[sizeof(config->wifi_pass) - 1] = '\0';
    config->backend_url[sizeof(config->backend_url) - 1] = '\0';
    config->api_key[sizeof(config->api_key) - 1] = '\0';
    config->panel[sizeof(config->panel) - 1] = '\0';
    config->hardware_preset[sizeof(config->hardware_preset) - 1] = '\0';
    config->hostname[sizeof(config->hostname) - 1] = '\0';
    config->name[sizeof(config->name) - 1] = '\0';
    config->admin_user[sizeof(config->admin_user) - 1] = '\0';
    config->admin_pass[sizeof(config->admin_pass) - 1] = '\0';
    config->ap_psk[sizeof(config->ap_psk) - 1] = '\0';
}

// The config blob at `offset`, over the defaults already in s_config. False
// when there is none there (erased, another version, a torn write).
static bool load_from(uint32_t offset)
{
    const uint8_t *flash = (const uint8_t *)(XIP_BASE + offset);
    const pk_config_blob_t *blob = (const pk_config_blob_t *)flash;
    if (blob->magic != PK_CONFIG_MAGIC) return false;

    if (blob->version == PK_CONFIG_VERSION) {
        if (crc32_of(&blob->config, sizeof(blob->config)) != blob->crc) return false;
        s_config = blob->config;
    } else if (blob->version == PK_CONFIG_VERSION_2) {
        const pk_config_blob_v2_t *old = (const pk_config_blob_v2_t *)flash;
        if (crc32_of(&old->config, sizeof(old->config)) != old->crc) return false;
        // Defaults for everything v2 did not have, then the old fields over them.
        memcpy(&s_config, &old->config, offsetof(pk_config_v2_t, deep_sleep) + 1);
    } else {
        return false;
    }
    terminate_strings(&s_config);
    return true;
}

// The cloud link's sector: a blob pk_cloud_store.c reads and writes.
static bool cloud_link_save(void)
{
    static_assert(PK_CLOUD_BLOB_SIZE <= FLASH_SECTOR_SIZE, "cloud link blob too large");
    static uint8_t page_buffer[((PK_CLOUD_BLOB_SIZE + FLASH_PAGE_SIZE - 1) / FLASH_PAGE_SIZE) * FLASH_PAGE_SIZE];
    const uint8_t *current = (const uint8_t *)(XIP_BASE + PK_FLASH_CLOUD_OFFSET);
    memset(page_buffer, 0xFF, sizeof(page_buffer));
    if (pk_cloud_link_encode(pk_cloud_link(), page_buffer, sizeof(page_buffer)) == 0) return false;
    if (memcmp(current, page_buffer, PK_CLOUD_BLOB_SIZE) == 0) return true; // spare the erase cycle
    // A board that never had a link and still has none keeps its sector
    // erased: nothing to write.
    static pk_cloud_link_t stored;
    static const pk_cloud_link_t none;
    if (!pk_cloud_link_decode(current, PK_CLOUD_BLOB_SIZE, &stored) &&
        memcmp(pk_cloud_link(), &none, sizeof(none)) == 0) {
        return true;
    }
    uint32_t interrupts = save_and_disable_interrupts();
    flash_range_erase(PK_FLASH_CLOUD_OFFSET, FLASH_SECTOR_SIZE);
    flash_range_program(PK_FLASH_CLOUD_OFFSET, page_buffer, sizeof(page_buffer));
    restore_interrupts(interrupts);
    return memcmp(current, page_buffer, PK_CLOUD_BLOB_SIZE) == 0;
}

void pk_config_load(void)
{
    pk_config_defaults(&s_config);
    // No blob there (a board from before the link, a torn write): no link.
    pk_cloud_link_decode((const uint8_t *)(XIP_BASE + PK_FLASH_CLOUD_OFFSET), PK_CLOUD_BLOB_SIZE, pk_cloud_link());
    if (load_from(PK_FLASH_CONFIG_OFFSET)) return;
    // Firmware from before 2026-10-21 kept it in the last sector
    // (pk_flash_layout.h): carried over once, to where an RP2350 update
    // cannot erase it.
    if (load_from(PK_FLASH_LEGACY_CONFIG_OFFSET)) pk_config_save();
}

bool pk_config_save(void)
{
    static_assert(sizeof(pk_config_blob_t) <= FLASH_SECTOR_SIZE, "config blob too large");
    static_assert(offsetof(pk_config_v2_t, deep_sleep) == offsetof(pk_config_t, deep_sleep),
                  "v2 config must stay a prefix of the current one");
    // Flash programming needs page-aligned, page-multiple writes.
    static uint8_t page_buffer[((sizeof(pk_config_blob_t) + FLASH_PAGE_SIZE - 1) /
                                FLASH_PAGE_SIZE) * FLASH_PAGE_SIZE];
    // The cloud link is saved with the config: one call keeps both, and
    // each sector is written only when what it holds changed.
    bool link_saved = cloud_link_save();
    const pk_config_blob_t *current = (const pk_config_blob_t *)(XIP_BASE + PK_FLASH_CONFIG_OFFSET);
    if (current->magic == PK_CONFIG_MAGIC && current->version == PK_CONFIG_VERSION &&
        memcmp(&current->config, &s_config, sizeof(s_config)) == 0) {
        return link_saved; // nothing changed: spare the erase cycle
    }

    memset(page_buffer, 0xFF, sizeof(page_buffer));
    pk_config_blob_t *blob = (pk_config_blob_t *)page_buffer;
    blob->magic = PK_CONFIG_MAGIC;
    blob->version = PK_CONFIG_VERSION;
    blob->config = s_config;
    blob->crc = crc32_of(&s_config, sizeof(s_config));

    // Flash writes stall XIP: disable interrupts for the erase+program pair.
    // The CYW43 driver tolerates the short outage (poll architecture).
    uint32_t interrupts = save_and_disable_interrupts();
    flash_range_erase(PK_FLASH_CONFIG_OFFSET, FLASH_SECTOR_SIZE);
    flash_range_program(PK_FLASH_CONFIG_OFFSET, page_buffer, sizeof(page_buffer));
    restore_interrupts(interrupts);

    current = (const pk_config_blob_t *)(XIP_BASE + PK_FLASH_CONFIG_OFFSET);
    return memcmp(current, page_buffer, sizeof(pk_config_blob_t)) == 0 && link_saved;
}

void pk_config_factory_reset(void)
{
    uint32_t interrupts = save_and_disable_interrupts();
    flash_range_erase(PK_FLASH_CONFIG_OFFSET, FLASH_SECTOR_SIZE);
    flash_range_erase(PK_FLASH_STATE_OFFSET, FLASH_SECTOR_SIZE);
    // Or the next boot would carry the old settings over again.
    flash_range_erase(PK_FLASH_LEGACY_CONFIG_OFFSET, FLASH_SECTOR_SIZE);
    // The link and the key it was made with: a reset board is a new frame.
    flash_range_erase(PK_FLASH_CLOUD_OFFSET, FLASH_SECTOR_SIZE);
    restore_interrupts(interrupts);
    pk_config_defaults(&s_config);
    pk_cloud_link_defaults(pk_cloud_link());
}

bool pk_config_wifi_ready(void)
{
    return s_config.wifi_ssid[0] != '\0';
}

bool pk_config_backend_ready(void)
{
    return s_config.backend_url[0] != '\0' && s_config.frame_id != 0 &&
           s_config.api_key[0] != '\0';
}
