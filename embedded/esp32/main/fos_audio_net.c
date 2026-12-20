#include "fos_audio_net.h"

#include <stdio.h>
#include <string.h>

#include "esp_crt_bundle.h"
#include "esp_log.h"
#include "esp_tls.h"

#include "fos_netguard.h"

static const char *TAG = "fos_audio_net";

#define REDIRECTS_MAX 5
#define READ_TIMEOUT_MS 15000

void fos_audio_net_close(fos_audio_conn_t *conn)
{
    if (conn->tls) esp_tls_conn_destroy((esp_tls_t *)conn->tls);
    conn->tls = NULL;
    conn->body_len = conn->body_at = 0;
}

/* One hop: checked, connected, asked, its head read. 1 answered, 0 failed
 * (`error` said). A sound stopped meanwhile stops it between two reads: a
 * server that sends its head a byte at a time would hold its reader. */
static int hop(fos_audio_conn_t *conn, const char *url, long long range_from, volatile bool *cancel, char *error,
               size_t error_len)
{
    fos_audio_url_t parts;
    if (!fos_audio_url_parse(url, &parts)) {
        snprintf(error, error_len, "not an http or https address");
        return 0;
    }
    char reason[96];
    fos_netguard_pin_t pin;
    switch (fos_netguard_check_url_pinned(url, reason, sizeof(reason), &pin)) {
    case FOS_NETGUARD_ALLOWED:
        break;
    case FOS_NETGUARD_UNRESOLVED:
        snprintf(error, error_len, "%s", reason);
        return 0;
    default:
        snprintf(error, error_len, FOS_NETGUARD_BLOCK_FMT, "", reason);
        return 0;
    }
    if (!fos_netguard_pin_for_task(&pin)) {
        snprintf(error, error_len, "too many connections at once");
        return 0;
    }
    /* esp-tls takes the host without an IPv6 literal's brackets. */
    const char *host = parts.host;
    size_t host_len = strlen(host);
    if (host[0] == '[') host++, host_len -= 2;
    esp_tls_cfg_t cfg = {
        .timeout_ms = READ_TIMEOUT_MS,
        .is_plain_tcp = !parts.tls,
        .crt_bundle_attach = parts.tls ? esp_crt_bundle_attach : NULL,
    };
    esp_tls_t *tls = esp_tls_init();
    int connected = tls ? esp_tls_conn_new_sync(host, (int)host_len, parts.port, &cfg, tls) : -1;
    fos_netguard_unpin_for_task();
    if (connected != 1) {
        if (tls) esp_tls_conn_destroy(tls);
        snprintf(error, error_len, "could not connect to %s", parts.host);
        return 0;
    }
    conn->tls = tls;
    char request[FOS_AUDIO_PATH_MAX + FOS_AUDIO_HOST_MAX + 192];
    int len = fos_audio_http_request(&parts, range_from, request, sizeof(request));
    for (int at = 0; len > 0 && at < len;) {
        ssize_t sent = esp_tls_conn_write(tls, request + at, (size_t)(len - at));
        if (sent <= 0) {
            snprintf(error, error_len, "%s closed the connection", parts.host);
            return 0;
        }
        at += (int)sent;
    }
    fos_audio_http_head_init(&conn->head);
    conn->body_len = conn->body_at = 0;
    while (!conn->head.done && !conn->head.bad) {
        ssize_t got = esp_tls_conn_read(tls, conn->body, sizeof(conn->body));
        if (got <= 0 || (cancel && *cancel)) {
            snprintf(error, error_len, "%s did not answer", parts.host);
            return 0;
        }
        size_t used = fos_audio_http_head_feed(&conn->head, conn->body, (size_t)got);
        if (conn->head.done) {
            conn->body_at = used;
            conn->body_len = (size_t)got;
        }
    }
    if (conn->head.bad) {
        snprintf(error, error_len, "%s answered no HTTP", parts.host);
        return 0;
    }
    return 1;
}

bool fos_audio_net_open(fos_audio_conn_t *conn, const char *url, long long range_from, volatile bool *cancel,
                        char *error, size_t error_len)
{
    conn->tls = NULL;
    snprintf(conn->url, sizeof(conn->url), "%s", url);
    for (int i = 0; i <= REDIRECTS_MAX; i++) {
        if (cancel && *cancel) {
            snprintf(error, error_len, "stopped");
            return false;
        }
        if (!hop(conn, conn->url, range_from, cancel, error, error_len)) {
            fos_audio_net_close(conn);
            return false;
        }
        int status = conn->head.status;
        if (status >= 300 && status < 400 && conn->head.location[0]) {
            char next[FOS_AUDIO_URL_MAX];
            if (!fos_audio_url_join(conn->url, conn->head.location, next, sizeof(next))) {
                fos_audio_net_close(conn);
                snprintf(error, error_len, "a redirect to an address this frame does not follow");
                return false;
            }
            fos_audio_net_close(conn);
            snprintf(conn->url, sizeof(conn->url), "%s", next);
            continue;
        }
        if (status < 200 || status >= 300) {
            fos_audio_net_close(conn);
            snprintf(error, error_len, "the server answered %d", status);
            return false;
        }
        if (conn->head.chunked) {
            fos_audio_net_close(conn);
            snprintf(error, error_len, "the server sent its answer in chunks");
            return false;
        }
        return true;
    }
    fos_audio_net_close(conn);
    snprintf(error, error_len, "too many redirects");
    return false;
}

int fos_audio_net_read(fos_audio_conn_t *conn, uint8_t *buf, size_t len)
{
    if (conn->body_at < conn->body_len) {
        size_t n = conn->body_len - conn->body_at;
        if (n > len) n = len;
        memcpy(buf, conn->body + conn->body_at, n);
        conn->body_at += n;
        return (int)n;
    }
    if (!conn->tls) return -1;
    ssize_t got = esp_tls_conn_read((esp_tls_t *)conn->tls, buf, len);
    if (got == 0) return 0;
    if (got < 0) {
        ESP_LOGD(TAG, "read: %d", (int)got);
        return -1;
    }
    return (int)got;
}
