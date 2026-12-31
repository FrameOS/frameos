#include "pk_ws.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "lwip/altcp.h"
#include "lwip/altcp_tcp.h"
#include "lwip/altcp_tls.h"
#include "lwip/dns.h"
#include "lwip/pbuf.h"
#include "mbedtls/ssl.h"
#include "pico/cyw43_arch.h"
#include "pico/stdlib.h"

#include "fos_url_guard.h"
#include "pk_http.h"
#include "pk_platform.h"
#include "pk_time.h"

// mbedTLS sends at most MBEDTLS_SSL_OUT_CONTENT_LEN (2048) a record and
// altcp_tls panics on a write that does not fit in one (pk_http.c).
#define PIECE 1024u
#define SEND_WAIT_MS 5000u
// Room for two messages of the longest kind kept, so one that is being
// handled does not stand in the way of the next.
#define QUEUE_SLACK 1024u

typedef struct {
    struct altcp_pcb *pcb;
    ip_addr_t addr;
    bool tls;
    bool dns_done;
    bool connected;
    bool upgraded;
    bool failed;    // the connection, or the protocol on it
    bool eof;       // the peer's FIN
    bool close_sent;
    int close_code;
    size_t unrecved; // bytes taken and not yet given back to the window
    pk_ws_head_t head;
    pk_ws_rx_t rx;
    uint8_t *queue;
    char host[128];
    char host_header[140];
    char path[160];
    char key[PK_WS_KEY_LEN];
    const char *bearer;
    uint16_t port;
} pk_ws_state_t;

static pk_ws_state_t s_ws;
// A DNS answer for a dial long given up must not land on the next one.
static uintptr_t s_generation = 0;

static bool past(absolute_time_t deadline)
{
    return absolute_time_diff_us(get_absolute_time(), deadline) < 0;
}

static bool parse_url(pk_ws_state_t *ws, const char *url)
{
    int port = 0;
    if (!fos_url_host_port(url, true, ws->host, sizeof(ws->host), &port)) return false;
    ws->tls = strncmp(url, "wss://", 6) == 0;
    ws->port = (uint16_t)port;
    const char *rest = strstr(url, "://");
    const char *slash = rest ? strchr(rest + 3, '/') : NULL;
    if (slash && strlen(slash) >= sizeof(ws->path)) return false;
    snprintf(ws->path, sizeof(ws->path), "%s", slash ? slash : "/");
    // The Host header names the port only where it is not the scheme's own.
    if (port == (ws->tls ? 443 : 80)) snprintf(ws->host_header, sizeof(ws->host_header), "%s", ws->host);
    else snprintf(ws->host_header, sizeof(ws->host_header), "%s:%d", ws->host, port);
    return true;
}

// Runs inside lwIP: copies, and nothing else.
static err_t on_recv(void *arg, struct altcp_pcb *pcb, struct pbuf *p, err_t err)
{
    (void)pcb;
    pk_ws_state_t *ws = arg;
    if (p == NULL) {
        ws->eof = true;
        return ERR_OK;
    }
    if (err != ERR_OK) {
        pbuf_free(p);
        ws->failed = true;
        return err;
    }
    for (struct pbuf *q = p; q != NULL && !ws->failed; q = q->next) {
        const uint8_t *data = q->payload;
        size_t len = q->len;
        if (!ws->head.done) {
            size_t took = pk_ws_head_feed(&ws->head, data, len);
            data += took;
            len -= took;
            if (ws->head.failed) ws->failed = true;
            if (!ws->head.done) continue;
            ws->upgraded = pk_ws_head_accepted(&ws->head, ws->key);
            if (!ws->upgraded) {
                ws->failed = true; // an answer, and not the upgrade: its status says why
                break;
            }
        }
        if (len > 0 && !pk_ws_rx_feed(&ws->rx, data, len)) ws->failed = true;
    }
    // Given back to the window as the main loop takes the messages
    // (give_back): a provider that sends faster than they are handled waits.
    ws->unrecved += p->tot_len;
    pbuf_free(p);
    return ERR_OK;
}

static void on_err(void *arg, err_t err)
{
    (void)err;
    pk_ws_state_t *ws = arg;
    ws->pcb = NULL; // lwIP already freed it
    ws->failed = true;
}

static err_t on_connected(void *arg, struct altcp_pcb *pcb, err_t err)
{
    pk_ws_state_t *ws = arg;
    if (err != ERR_OK) {
        ws->failed = true;
        return err;
    }
    static char request[768];
    size_t len = pk_ws_build_request(request, sizeof(request), ws->host_header, ws->path, ws->key, ws->bearer,
                                     "frameos-pico/" FRAMEOS_VERSION);
    if (len == 0 || len > PIECE || altcp_write(pcb, request, (u16_t)len, TCP_WRITE_FLAG_COPY) != ERR_OK) {
        ws->failed = true; // the pcb is still ours: pk_ws_open() lets it go
        return ERR_OK;
    }
    altcp_output(pcb);
    ws->connected = true;
    return ERR_OK;
}

static void on_dns(const char *name, const ip_addr_t *addr, void *arg)
{
    (void)name;
    if ((uintptr_t)arg != s_generation) return;
    if (addr == NULL) {
        s_ws.failed = true;
        return;
    }
    s_ws.addr = *addr;
    s_ws.dns_done = true;
}

// The window, opened again by what the main loop has taken off the queue.
static void give_back(void)
{
    pk_ws_state_t *ws = &s_ws;
    if (ws->pcb == NULL || ws->unrecved == 0) return;
    // While the queue is more than half full the provider waits.
    if (ws->upgraded && ws->rx.used + ws->rx.tail > ws->rx.cap / 2) return;
    cyw43_arch_lwip_begin();
    while (ws->pcb != NULL && ws->unrecved > 0) {
        u16_t part = ws->unrecved > 0xFFFFu ? 0xFFFFu : (u16_t)ws->unrecved;
        altcp_recved(ws->pcb, part);
        ws->unrecved -= part;
    }
    cyw43_arch_lwip_end();
}

static void drop_socket(void)
{
    pk_ws_state_t *ws = &s_ws;
    cyw43_arch_lwip_begin();
    if (ws->pcb != NULL) {
        altcp_arg(ws->pcb, NULL);
        altcp_recv(ws->pcb, NULL);
        altcp_err(ws->pcb, NULL);
        if (altcp_close(ws->pcb) != ERR_OK) altcp_abort(ws->pcb);
        ws->pcb = NULL;
    }
    cyw43_arch_lwip_end();
    free(ws->queue);
    ws->queue = NULL;
    ws->rx.buf = NULL;
    ws->rx.cap = 0;
    ws->rx.used = ws->rx.tail = 0;
    ws->connected = ws->upgraded = false;
}

bool pk_ws_open(const char *url, const char *bearer, size_t max_message, uint32_t timeout_ms,
                int *http_status)
{
    pk_ws_state_t *ws = &s_ws;
    if (http_status) *http_status = 0;
    if (ws->pcb != NULL || ws->queue != NULL) drop_socket();
    memset(ws, 0, sizeof(*ws));
    if (url == NULL || !parse_url(ws, url)) return false;
    ws->bearer = bearer;
    size_t cap = 2 * max_message + QUEUE_SLACK;
    // Before the TLS session's own memory, and let go after it.
    ws->queue = malloc(cap);
    if (ws->queue == NULL) return false;
    pk_ws_rx_init(&ws->rx, ws->queue, cap, max_message);
    pk_ws_head_init(&ws->head);
    uint8_t nonce[16];
    for (size_t i = 0; i < sizeof(nonce); i += 4) {
        uint32_t word = pk_random32();
        memcpy(nonce + i, &word, 4);
    }
    pk_ws_make_key(nonce, ws->key);
    s_generation++;

    absolute_time_t deadline = make_timeout_time_ms(timeout_ms > 0 ? timeout_ms : 20000);
    if (ws->tls) {
        // Certificate dates want the time; a pass's pull has usually set it.
        pk_time_start_sntp();
        absolute_time_t sntp_deadline = make_timeout_time_ms(8000);
        while (!pk_time_synced() && !past(sntp_deadline)) pk_wait_ms(10);
    }

    cyw43_arch_lwip_begin();
    err_t err = dns_gethostbyname(ws->host, &ws->addr, on_dns, (void *)s_generation);
    cyw43_arch_lwip_end();
    if (err == ERR_OK) ws->dns_done = true;
    else if (err != ERR_INPROGRESS) ws->failed = true;
    while (!ws->dns_done && !ws->failed) {
        if (past(deadline)) ws->failed = true;
        else pk_wait_ms(1);
    }

    if (!ws->failed) {
        cyw43_arch_lwip_begin();
        if (ws->tls) {
            struct altcp_tls_config *config = pk_http_tls_config();
            ws->pcb = config ? altcp_tls_new(config, IP_GET_TYPE(&ws->addr)) : NULL;
            // No session without the name it is checked against (pk_http.c).
            if (ws->pcb != NULL &&
                mbedtls_ssl_set_hostname((mbedtls_ssl_context *)altcp_tls_context(ws->pcb), ws->host) != 0) {
                altcp_abort(ws->pcb);
                ws->pcb = NULL;
            }
        } else {
            ws->pcb = altcp_tcp_new_ip_type(IP_GET_TYPE(&ws->addr));
        }
        if (ws->pcb == NULL) {
            ws->failed = true;
        } else {
            altcp_arg(ws->pcb, ws);
            altcp_recv(ws->pcb, on_recv);
            altcp_err(ws->pcb, on_err);
            if (altcp_connect(ws->pcb, &ws->addr, ws->port, on_connected) != ERR_OK) ws->failed = true;
        }
        cyw43_arch_lwip_end();
    }

    while (!ws->failed && !ws->upgraded && !ws->eof) {
        if (past(deadline)) ws->failed = true;
        else pk_wait_ms(1);
        give_back();
    }
    // The bearer is the caller's, and only the request needed it.
    ws->bearer = NULL;
    if (ws->upgraded && !ws->failed) return true;
    if (http_status && ws->head.done) *http_status = ws->head.status;
    drop_socket();
    return false;
}

bool pk_ws_is_open(void)
{
    const pk_ws_state_t *ws = &s_ws;
    return ws->pcb != NULL && ws->upgraded && !ws->failed && !ws->eof && ws->close_code == 0 && !ws->close_sent;
}

// One frame, masked as a client's must be, in pieces a TLS record holds.
static bool send_frame(uint8_t opcode, const char *payload, size_t len)
{
    pk_ws_state_t *ws = &s_ws;
    if (ws->pcb == NULL || !ws->upgraded || ws->failed || ws->eof) return false;
    uint8_t mask[4];
    uint32_t word = pk_random32();
    memcpy(mask, &word, 4);
    uint8_t header[PK_WS_HEADER_MAX];
    size_t header_len = pk_ws_frame_header(header, opcode, len, mask);
    size_t pieces = (len + PIECE - 1) / PIECE + 1;
    size_t need = header_len + len + pieces * 64u; // a record's own bytes, per piece

    absolute_time_t deadline = make_timeout_time_ms(SEND_WAIT_MS);
    for (;;) {
        if (ws->pcb == NULL || ws->failed) return false;
        cyw43_arch_lwip_begin();
        size_t room = ws->pcb ? altcp_sndbuf(ws->pcb) : 0;
        cyw43_arch_lwip_end();
        if (room >= need) break;
        if (past(deadline)) return false;
        pk_wait_ms(2);
    }

    static uint8_t piece[PIECE];
    bool ok = true;
    cyw43_arch_lwip_begin();
    if (ws->pcb == NULL) {
        ok = false;
    } else {
        ok = altcp_write(ws->pcb, header, (u16_t)header_len, TCP_WRITE_FLAG_COPY) == ERR_OK;
        for (size_t offset = 0; ok && offset < len; offset += PIECE) {
            size_t part = len - offset < PIECE ? len - offset : PIECE;
            memcpy(piece, payload + offset, part);
            pk_ws_mask(piece, part, mask, offset);
            ok = altcp_write(ws->pcb, piece, (u16_t)part, TCP_WRITE_FLAG_COPY) == ERR_OK;
        }
        if (ok) altcp_output(ws->pcb);
        // Half a frame on the wire is a stream nothing can read on.
        else ws->failed = true;
    }
    cyw43_arch_lwip_end();
    return ok;
}

bool pk_ws_send(const char *text, size_t len)
{
    if (s_ws.close_sent || s_ws.close_code != 0) return false;
    return send_frame(PK_WS_OP_TEXT, text, len);
}

bool pk_ws_next(pk_ws_message_t *message)
{
    pk_ws_state_t *ws = &s_ws;
    if (ws->queue == NULL) return false;
    while (pk_ws_rx_peek(&ws->rx, message)) {
        if (message->kind == PK_WS_OP_TEXT || message->kind == PK_WS_OP_BINARY) return true;
        if (message->kind == PK_WS_OP_PING) {
            // Answered with its own payload, which the queue still holds.
            send_frame(PK_WS_OP_PONG, message->data, message->len);
        } else if (message->kind == PK_WS_OP_CLOSE) {
            if (ws->close_code == 0) ws->close_code = pk_ws_close_code(message);
        }
        pk_ws_rx_pop(&ws->rx);
    }
    give_back();
    return false;
}

void pk_ws_pop(void)
{
    if (s_ws.queue == NULL) return;
    pk_ws_rx_pop(&s_ws.rx);
    give_back();
}

int pk_ws_closed_with(void)
{
    const pk_ws_state_t *ws = &s_ws;
    if (ws->close_code != 0) return ws->close_code;
    // Gone with no close frame: the code a client reports for that.
    return (ws->eof || ws->failed) ? 1006 : 0;
}

void pk_ws_close(uint32_t wait_ms)
{
    pk_ws_state_t *ws = &s_ws;
    if (ws->pcb == NULL && ws->queue == NULL) return;
    if (ws->pcb != NULL && ws->upgraded && !ws->failed && !ws->eof && !ws->close_sent) {
        static const char normal[2] = {0x03, (char)0xE8}; // 1000
        ws->close_sent = send_frame(PK_WS_OP_CLOSE, normal, sizeof(normal));
        // The provider answers a close with its own, then ends the stream:
        // what it still had to say (a 4401 on its way) is read meanwhile.
        absolute_time_t deadline = make_timeout_time_ms(wait_ms);
        while (ws->close_sent && ws->pcb != NULL && !ws->failed && !ws->eof && ws->close_code == 0 &&
               !past(deadline)) {
            pk_ws_message_t message;
            while (pk_ws_next(&message)) pk_ws_pop(); // nothing more is handled
            pk_wait_ms(2);
        }
    }
    // A close already in the queue is still the reason the socket ended.
    pk_ws_message_t message;
    while (ws->queue != NULL && pk_ws_next(&message)) pk_ws_pop();
    int code = pk_ws_closed_with();
    bool sent = ws->close_sent;
    drop_socket();
    ws->close_code = code;
    ws->close_sent = sent;
}
