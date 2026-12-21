#pragma once

#include "esp_http_client.h"

/* esp_http_client_read, and -1 for a read that met a TLS failure whatever it
 * handed over. mbedTLS forbids reading a connection again after a fatal
 * error, and ESP-IDF does not always say there was one: an AES operation that
 * found no DMA memory for its bounce buffer fails with a raw -1, which the
 * transport takes for a clean close (ERR_TCP_TRANSPORT_CONNECTION_CLOSED_BY_FIN
 * is -1 too), so esp_http_client_read hands over what it had as a short read,
 * and the next one was a second mbedtls_ssl_read on the broken context. With
 * the dynamic record buffers that broke the PSRAM heap, or faulted in lwIP
 * freeing a receive buffer (the SenseCAP Indicator's Gallery with its internal
 * RAM short, 2026-12-21; reproduced by failing one such allocation). What
 * esp-tls captured says the connection is gone. Every reader of a body loops
 * until a read that is not positive, so it stops there; plain HTTP has nothing
 * to capture. */
static inline int fos_http_read(esp_http_client_handle_t client, char *buf, int len)
{
    int r = esp_http_client_read(client, buf, len);
    int tls_code = 0;
    esp_http_client_get_and_clear_last_tls_error(client, &tls_code, NULL);
    return tls_code != 0 ? -1 : r;
}

/* Before a body is read: what the setup captured is not the body's (a
 * resumed handshake the glue gave up on, then made whole). */
static inline void fos_http_forget_tls_error(esp_http_client_handle_t client)
{
    esp_http_client_get_and_clear_last_tls_error(client, NULL, NULL);
}
