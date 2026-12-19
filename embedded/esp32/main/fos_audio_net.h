/*
 * A sound read off the network (docs/audio.md "ESP32"): an HTTP/1.0 GET of
 * its own over esp-tls, plain or TLS, because a radio answers what ESP-IDF's
 * client does not read (SHOUTcast's "ICY 200 OK") and is read for hours.
 * Every hop (a redirect, a playlist's entry) is checked by the network guard
 * and the connect pinned to the address it checked (fos_netguard.h), as a
 * scene's own requests are. One connection a sound, on its reader's task,
 * beside the scene's I/O task's: the TLS session's buffers are mbedTLS's,
 * in PSRAM (CONFIG_MBEDTLS_EXTERNAL_MEM_ALLOC).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "fos_audio_stream.h"

typedef struct {
    void *tls;                    /* esp_tls_t */
    fos_audio_http_head_t head;   /* the answer's head */
    uint8_t body[1024];           /* body bytes that came with the head */
    size_t body_len, body_at;
    char url[FOS_AUDIO_URL_MAX];  /* where it was answered, after redirects */
} fos_audio_conn_t;

/* GET `url` (from byte `range_from` when > 0), following up to five
 * redirects. True with the head read and the body next; false with `error`
 * said in words a scene can show. `cancel`, when it turns true, stops a
 * connect between hops. */
bool fos_audio_net_open(fos_audio_conn_t *conn, const char *url, long long range_from, volatile bool *cancel,
                        char *error, size_t error_len);
/* The body's next bytes: their number, 0 at its end, -1 on an error or 15 s
 * without a byte. */
int fos_audio_net_read(fos_audio_conn_t *conn, uint8_t *buf, size_t len);
void fos_audio_net_close(fos_audio_conn_t *conn);
