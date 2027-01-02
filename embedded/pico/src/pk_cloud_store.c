#include "pk_cloud_store.h"

#include <stdio.h>
#include <string.h>

#include "fos_url_guard.h"

#define PK_CLOUD_MAGIC 0x504B434Cu // "PKCL"
#define PK_CLOUD_VERSION 1u

static pk_cloud_link_t s_link;

pk_cloud_link_t *pk_cloud_link(void)
{
    return &s_link;
}

void pk_cloud_link_defaults(pk_cloud_link_t *link)
{
    memset(link, 0, sizeof(*link));
}

pk_cloud_state_t pk_cloud_link_state(const pk_cloud_link_t *link)
{
    if (!link->cloud_url[0]) return PK_CLOUD_NONE;
    // A new claim token is a new enrollment, whatever the board holds.
    if (link->claim_token[0]) return PK_CLOUD_PENDING;
    if (link->access_token[0] && link->frame_id[0]) return PK_CLOUD_ENROLLED;
    return PK_CLOUD_NONE;
}

const char *pk_cloud_state_name(pk_cloud_state_t state)
{
    switch (state) {
        case PK_CLOUD_PENDING: return "pending";
        case PK_CLOUD_ENROLLED: return "enrolled";
        default: return "none";
    }
}

static pk_set_result_t reply(pk_set_result_t result, char *message, size_t cap, const char *text)
{
    if (message && cap) snprintf(message, cap, "%s", text);
    return result;
}

void pk_cloud_link_forget_identity(pk_cloud_link_t *link)
{
    memset(link->claim_token, 0, sizeof(link->claim_token));
    memset(link->access_token, 0, sizeof(link->access_token));
    memset(link->frame_id, 0, sizeof(link->frame_id));
    memset(link->ws_path, 0, sizeof(link->ws_path));
    memset(link->ws_url, 0, sizeof(link->ws_url));
    link->rejections = 0;
}

// A token is what a provider mints: printable, no spaces, nothing a header
// or a JSON string would have to escape.
static bool token_ok(const char *value)
{
    for (const unsigned char *p = (const unsigned char *)value; *p; p++) {
        if (*p <= ' ' || *p >= 0x7F || *p == '"' || *p == '\\') return false;
    }
    return true;
}

pk_set_result_t pk_cloud_link_set(pk_cloud_link_t *link, const char *key, const char *value,
                                  char *message, size_t message_cap)
{
    if (value == NULL) value = "";
    if (strcmp(key, "cloud_url") == 0) {
        char url[PK_URL_LEN];
        size_t len = strlen(value);
        while (len > 0 && value[len - 1] == '/') len--;
        if (len >= sizeof(url)) {
            return reply(PK_SET_INVALID, message, message_cap, "cloud_url is too long");
        }
        memcpy(url, value, len);
        url[len] = '\0';
        if (len == 0) {
            memset(link->cloud_url, 0, sizeof(link->cloud_url));
            pk_cloud_link_forget_identity(link);
            return reply(PK_SET_OK, message, message_cap, "cloud link cleared");
        }
        const char *why = NULL;
        if (!fos_url_transport_ok(url, false, &why)) {
            char text[128];
            snprintf(text, sizeof(text), "cloud_url refused: %s", why ? why : "not a provider URL");
            return reply(PK_SET_INVALID, message, message_cap, text);
        }
        // One host, no path: every route is the provider's own.
        const char *host = strstr(url, "://");
        if (host == NULL || strchr(host + 3, '/') != NULL || strchr(host + 3, '?') != NULL ||
            strchr(host + 3, '#') != NULL) {
            return reply(PK_SET_INVALID, message, message_cap,
                         "cloud_url is a provider's origin, like https://cloud.frameos.net");
        }
        if (strcmp(url, link->cloud_url) != 0) {
            // Nothing a provider handed out goes to another one.
            pk_cloud_link_forget_identity(link);
            memset(link->cloud_url, 0, sizeof(link->cloud_url));
            memcpy(link->cloud_url, url, len);
        }
        return reply(PK_SET_OK, message, message_cap, "cloud_url saved");
    }
    if (strcmp(key, "claim_token") == 0) {
        size_t len = strlen(value);
        if (len >= sizeof(link->claim_token)) {
            return reply(PK_SET_INVALID, message, message_cap, "claim_token is too long");
        }
        if (!token_ok(value)) {
            return reply(PK_SET_INVALID, message, message_cap, "claim_token is not a token");
        }
        memset(link->claim_token, 0, sizeof(link->claim_token));
        memcpy(link->claim_token, value, len);
        link->rejections = 0;
        return reply(PK_SET_OK, message, message_cap,
                     len ? "claim_token saved; the frame enrolls once it is on Wi-Fi" : "claim_token cleared");
    }
    return reply(PK_SET_UNKNOWN_KEY, message, message_cap, "unknown key");
}

static void copy_text(char *dst, size_t cap, const char *src)
{
    memset(dst, 0, cap);
    if (src) snprintf(dst, cap, "%s", src);
}

void pk_cloud_link_enrolled(pk_cloud_link_t *link, const char *access_token, const char *frame_id,
                            const char *ws_path, const char *ws_url)
{
    copy_text(link->access_token, sizeof(link->access_token), access_token);
    copy_text(link->frame_id, sizeof(link->frame_id), frame_id);
    // An absolute path on the provider's host, or the documented one.
    copy_text(link->ws_path, sizeof(link->ws_path),
              ws_path && ws_path[0] == '/' ? ws_path : PK_CLOUD_DEFAULT_WS_PATH);
    copy_text(link->ws_url, sizeof(link->ws_url), ws_url);
    memset(link->claim_token, 0, sizeof(link->claim_token));
    link->rejections = 0;
}

static uint32_t crc32_of(const uint8_t *bytes, size_t len)
{
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; i++) {
        crc ^= bytes[i];
        for (int bit = 0; bit < 8; bit++) crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
    }
    return ~crc;
}

static void put32(uint8_t *out, uint32_t value)
{
    out[0] = (uint8_t)value;
    out[1] = (uint8_t)(value >> 8);
    out[2] = (uint8_t)(value >> 16);
    out[3] = (uint8_t)(value >> 24);
}

static uint32_t get32(const uint8_t *in)
{
    return (uint32_t)in[0] | ((uint32_t)in[1] << 8) | ((uint32_t)in[2] << 16) | ((uint32_t)in[3] << 24);
}

size_t pk_cloud_link_encode(const pk_cloud_link_t *link, uint8_t *out, size_t cap)
{
    if (cap < PK_CLOUD_BLOB_SIZE) return 0;
    put32(out, PK_CLOUD_MAGIC);
    put32(out + 4, PK_CLOUD_VERSION);
    memcpy(out + 8, link, sizeof(*link));
    put32(out + 8 + sizeof(*link), crc32_of(out + 8, sizeof(*link)));
    return PK_CLOUD_BLOB_SIZE;
}

bool pk_cloud_link_decode(const uint8_t *data, size_t len, pk_cloud_link_t *out)
{
    pk_cloud_link_defaults(out);
    if (data == NULL || len < PK_CLOUD_BLOB_SIZE) return false;
    if (get32(data) != PK_CLOUD_MAGIC || get32(data + 4) != PK_CLOUD_VERSION) return false;
    if (get32(data + 8 + sizeof(*out)) != crc32_of(data + 8, sizeof(*out))) return false;
    memcpy(out, data + 8, sizeof(*out));
    // Whatever flash held, every string the firmware reads ends.
    out->cloud_url[sizeof(out->cloud_url) - 1] = '\0';
    out->claim_token[sizeof(out->claim_token) - 1] = '\0';
    out->access_token[sizeof(out->access_token) - 1] = '\0';
    out->frame_id[sizeof(out->frame_id) - 1] = '\0';
    out->ws_path[sizeof(out->ws_path) - 1] = '\0';
    out->ws_url[sizeof(out->ws_url) - 1] = '\0';
    return true;
}
