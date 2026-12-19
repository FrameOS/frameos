/* A Samsung EMDX on the network, from the board (fos_emdx.h). The bytes are
 * fos_mdc.c's; this is the socket, the TLS, the task and the listener. */

#include "fos_emdx.h"
#include "fos_client.h"

#include <stdio.h>
#include <string.h>

#include "sdkconfig.h"

#if CONFIG_IDF_TARGET_ESP32S3

#include <errno.h>
#include <fcntl.h>
#include <sys/time.h>
#include <time.h>

#include "cJSON.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lwip/netdb.h"
#include "lwip/sockets.h"
#include "mbedtls/net_sockets.h"
#include "mbedtls/ssl.h"
#if defined(MBEDTLS_PSA_CRYPTO_C)
#include "psa/crypto.h"
#endif

#include "fos_config.h"
#include "fos_mdc.h"
#include "fos_wifi.h"
#include "frameos_nim.h"

static const char *TAG = "emdx";

/* The handshake (mbedTLS, 4.6 KB on the HTTP task) and the listener's
 * buffers on the heap: the deepest frame is under 6 KB. */
#define TASK_STACK 8192
#define CONNECT_TIMEOUT_MS 5000
#define IO_TIMEOUT_MS 10000
/* An answer to a question: the battery took a second on an EM32DX. */
#define REPLY_TIMEOUT_MS 3000
/* From the command to the picture's last byte: a 32" BMP is 11 MB over the
 * display's Wi-Fi (4.6 s on an EM32DX, 2026-12-19). */
#define SERVE_WINDOW_MS 90000
/* After the picture went out whole, how long the display's word on it
 * (`Successful`) is waited for. */
#define PROGRESS_WAIT_MS 5000
/* A boot's Wi-Fi can take a while (a scan, DHCP): a board the display
 * powers has about three minutes before its port goes dark. */
#define WIFI_WAIT_MS 120000
/* A display not on the network is asleep: tried every minute while a
 * picture waits. One that answers and fails is tried after a minute, then
 * two, four, up to half an hour (the Linux driver's backoff). */
#define ASLEEP_RETRY_MS 60000
#define FAILED_RETRY_MAX_MS (30 * 60 * 1000)
/* A status read with nothing else to do is tried this many times, this far
 * apart: a display that powers its USB port has its network up a little
 * after it, and one that does not answer by then sleeps. */
#define CHECK_TRIES 4
#define CHECK_RETRY_MS 20000
#define HEAD_MAX 1536
#define BODY_MAX 2048
#define CHUNK 4096

/* ------------------------------------------------------------ state */

static SemaphoreHandle_t s_lock;
static TaskHandle_t s_task;
static char s_host[64];
static char s_pin[17];
static uint8_t s_standby_wanted = FOS_MDC_STANDBY_KEEP;
static bool s_via_network;
static bool s_check_wanted;
static fos_emdx_status_t s_status = {.battery = -1, .network_standby = -1, .content_source = -1};

/* A picture: what the panel handed in, its strings copied. */
typedef struct {
    bool set;
    fos_usb_picture_t pic;
    char name[FOS_USB_VOLUME_NAME_MAX];
    char extension[8];
    uint8_t *owned;
    void (*release)(void *);
    bool waited_for; /* a caller blocks on it (the panel buffer) */
    int64_t since_us;
    uint32_t tries;
    bool said_waiting;
} picture_t;

/* `pending` is the newest one, not started; `active` the one being sent or
 * tried again. Both the lock's. */
static picture_t s_pending, s_active;
/* The newest picture done with: sent, or given up. */
static volatile uint32_t s_finished;

static void lock(void)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
}

static void unlock(void)
{
    xSemaphoreGive(s_lock);
}

static void log_line(const char *line)
{
    frameos_nim_log_hook(line);
}

static void log_error(const char *step, const char *error)
{
    char line[256];
    snprintf(line, sizeof(line), "{\"event\":\"emdx:error\",\"source\":\"esp32\",\"step\":\"%s\",\"error\":\"%s\"}",
             step, error);
    log_line(line);
}

static void finished(uint32_t number)
{
    if (number > s_finished) s_finished = number;
}

static void release_picture(picture_t *p)
{
    if (p->set && p->owned && p->release) p->release(p->owned);
    memset(p, 0, sizeof(*p));
}

/* ------------------------------------------------------------ MDC */

typedef struct {
    int fd;
    mbedtls_net_context net;
    mbedtls_ssl_context ssl;
    mbedtls_ssl_config conf;
    bool tls;
    char local_ip[16];
} conn_t;

typedef enum { OPEN_OK = 0, OPEN_ASLEEP, OPEN_FAILED } open_result_t;

static int rng(void *ctx, unsigned char *out, size_t len)
{
    (void)ctx;
    esp_fill_random(out, len);
    return 0;
}

static int64_t now_ms(void)
{
    return esp_timer_get_time() / 1000;
}

/* `n` bytes off the plain socket (the greeting), within `timeout_ms`. */
static bool plain_read(int fd, uint8_t *out, size_t n, int timeout_ms)
{
    size_t got = 0;
    int64_t end = now_ms() + timeout_ms;
    while (got < n) {
        int64_t left = end - now_ms();
        if (left <= 0) return false;
        fd_set r;
        FD_ZERO(&r);
        FD_SET(fd, &r);
        struct timeval tv = {.tv_sec = (time_t)(left / 1000), .tv_usec = (suseconds_t)((left % 1000) * 1000)};
        if (select(fd + 1, &r, NULL, NULL, &tv) <= 0) return false;
        int k = recv(fd, out + got, n - got, 0);
        if (k <= 0) return false;
        got += (size_t)k;
    }
    return true;
}

/* `n` bytes of TLS within `timeout_ms`: -1 timed out with nothing read, -2
 * the connection failed, else what was read (all of it unless `partial`). */
static int tls_read(conn_t *c, uint8_t *out, size_t n, uint32_t timeout_ms, bool partial)
{
    size_t got = 0;
    int64_t end = now_ms() + timeout_ms;
    while (got < n) {
        int64_t left = end - now_ms();
        if (left <= 0) return got ? (int)got : -1;
        mbedtls_ssl_conf_read_timeout(&c->conf, (uint32_t)left);
        int r = mbedtls_ssl_read(&c->ssl, out + got, n - got);
        if (r > 0) {
            got += (size_t)r;
            if (partial) return (int)got;
            continue;
        }
        if (r == MBEDTLS_ERR_SSL_TIMEOUT) return got ? (int)got : -1;
        if (r == MBEDTLS_ERR_SSL_WANT_READ || r == MBEDTLS_ERR_SSL_WANT_WRITE) continue;
#ifdef MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET
        if (r == MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET) continue;
#endif
        return -2;
    }
    return (int)got;
}

static bool tls_write(conn_t *c, const uint8_t *bytes, size_t n)
{
    size_t sent = 0;
    while (sent < n) {
        int r = mbedtls_ssl_write(&c->ssl, bytes + sent, n - sent);
        if (r > 0) {
            sent += (size_t)r;
        } else if (r != MBEDTLS_ERR_SSL_WANT_READ && r != MBEDTLS_ERR_SSL_WANT_WRITE) {
            return false;
        }
    }
    return true;
}

static void conn_close(conn_t *c)
{
    if (c->tls) {
        mbedtls_ssl_close_notify(&c->ssl);
        mbedtls_ssl_free(&c->ssl);
        mbedtls_ssl_config_free(&c->conf);
        c->tls = false;
    }
    if (c->fd >= 0) {
        close(c->fd);
        c->fd = -1;
    }
}

/* A connect to the display that gives up after `timeout_ms`. */
static int connect_within(const struct sockaddr_in *to, int timeout_ms, bool *asleep)
{
    *asleep = false;
    int fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (fd < 0) return -1;
    int flags = fcntl(fd, F_GETFL, 0);
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    int r = connect(fd, (const struct sockaddr *)to, sizeof(*to));
    if (r != 0 && errno != EINPROGRESS) {
        *asleep = errno == EHOSTUNREACH || errno == ECONNREFUSED || errno == ENETUNREACH;
        close(fd);
        return -1;
    }
    if (r != 0) {
        fd_set w;
        FD_ZERO(&w);
        FD_SET(fd, &w);
        struct timeval tv = {.tv_sec = timeout_ms / 1000, .tv_usec = (timeout_ms % 1000) * 1000};
        int error = 0;
        socklen_t len = sizeof(error);
        if (select(fd + 1, NULL, &w, NULL, &tv) <= 0 || getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &len) != 0 ||
            error != 0) {
            /* No answer within the time, or one that says nobody listens:
             * a display asleep is off the network. */
            *asleep = true;
            close(fd);
            return -1;
        }
    }
    fcntl(fd, F_SETFL, flags);
    return fd;
}

static open_result_t conn_open(conn_t *c, const char *host, const char *pin, const char **why)
{
    memset(c, 0, sizeof(*c));
    c->fd = -1;
    struct addrinfo hints = {.ai_family = AF_INET, .ai_socktype = SOCK_STREAM};
    struct addrinfo *found = NULL;
    if (getaddrinfo(host, "1515", &hints, &found) != 0 || !found) {
        *why = "the display's address does not resolve";
        return OPEN_FAILED;
    }
    struct sockaddr_in to;
    memcpy(&to, found->ai_addr, sizeof(to));
    freeaddrinfo(found);
    bool asleep = false;
    c->fd = connect_within(&to, CONNECT_TIMEOUT_MS, &asleep);
    if (c->fd < 0) {
        *why = asleep ? "the display does not answer: asleep, or not reachable from the board's network?" : "no socket for the display";
        return asleep ? OPEN_ASLEEP : OPEN_FAILED;
    }
    struct sockaddr_in local;
    socklen_t local_len = sizeof(local);
    if (getsockname(c->fd, (struct sockaddr *)&local, &local_len) == 0) {
        inet_ntoa_r(local.sin_addr, c->local_ip, sizeof(c->local_ip));
    }
    uint8_t greeting[FOS_MDC_BANNER_LEN];
    if (!plain_read(c->fd, greeting, sizeof(greeting), IO_TIMEOUT_MS) ||
        memcmp(greeting, FOS_MDC_GREETING, FOS_MDC_BANNER_LEN) != 0) {
        *why = "the display did not offer TLS on 1515: is it an EMDX, with network control on?";
        conn_close(c);
        return OPEN_FAILED;
    }
#if defined(MBEDTLS_PSA_CRYPTO_C)
    psa_crypto_init();
#endif
    c->net.fd = c->fd;
    mbedtls_ssl_init(&c->ssl);
    mbedtls_ssl_config_init(&c->conf);
    c->tls = true;
    /* The display's certificate is its own self-signed one, as Samsung's
     * tools take it: the TLS keeps the PIN off the wire for a listener on the
     * LAN, nothing more (the Linux driver's README). */
    if (mbedtls_ssl_config_defaults(&c->conf, MBEDTLS_SSL_IS_CLIENT, MBEDTLS_SSL_TRANSPORT_STREAM,
                                    MBEDTLS_SSL_PRESET_DEFAULT) != 0) {
        *why = "no TLS for the display";
        conn_close(c);
        return OPEN_FAILED;
    }
    mbedtls_ssl_conf_authmode(&c->conf, MBEDTLS_SSL_VERIFY_NONE);
    mbedtls_ssl_conf_rng(&c->conf, rng, NULL);
    mbedtls_ssl_conf_read_timeout(&c->conf, IO_TIMEOUT_MS);
    if (mbedtls_ssl_setup(&c->ssl, &c->conf) != 0) {
        *why = "no room for the display's TLS";
        conn_close(c);
        return OPEN_FAILED;
    }
    mbedtls_ssl_set_bio(&c->ssl, &c->net, mbedtls_net_send, NULL, mbedtls_net_recv_timeout);
    int r;
    int64_t end = now_ms() + IO_TIMEOUT_MS;
    while ((r = mbedtls_ssl_handshake(&c->ssl)) != 0) {
        if ((r != MBEDTLS_ERR_SSL_WANT_READ && r != MBEDTLS_ERR_SSL_WANT_WRITE) || now_ms() > end) {
            ESP_LOGW(TAG, "handshake: -0x%04x", (unsigned)-r);
            *why = "the TLS with the display failed";
            conn_close(c);
            return OPEN_FAILED;
        }
    }
    if (!tls_write(c, (const uint8_t *)pin, strlen(pin))) {
        *why = "the display closed the connection";
        conn_close(c);
        return OPEN_FAILED;
    }
    char answer[FOS_MDC_AUTH_ANSWER_MAX];
    int got = tls_read(c, (uint8_t *)answer, FOS_MDC_BANNER_LEN, IO_TIMEOUT_MS, false);
    size_t len = got > 0 ? (size_t)got : 0;
    if (len == FOS_MDC_BANNER_LEN && memcmp(answer, "MDCAUTH<<FAIL", 13) == 0) {
        int more = tls_read(c, (uint8_t *)answer + len, 5, 1000, false);
        if (more > 0) len += (size_t)more;
    }
    switch (fos_mdc_auth_answer(answer, len)) {
        case FOS_MDC_AUTH_OK:
            return OPEN_OK;
        case FOS_MDC_AUTH_BAD_PIN:
            *why = "the display refused the PIN";
            break;
        case FOS_MDC_AUTH_BLOCKED:
            *why = "the display is blocking connections after wrong PINs: wait and try again";
            break;
        case FOS_MDC_AUTH_REFUSED:
            *why = "the display refused the connection";
            break;
        default:
            *why = "the display answered the PIN with something unexpected";
            break;
    }
    conn_close(c);
    return OPEN_FAILED;
}

/* A question and its answer, into `rest` (FOS_MDC_COMMAND_MAX bytes). */
static bool ask(conn_t *c, uint8_t command, const uint8_t *data, uint8_t len, uint8_t *rest, fos_mdc_reply_t *reply)
{
    uint8_t wire[16];
    size_t n = fos_mdc_command(command, data, len, wire, sizeof(wire));
    if (!n || !tls_write(c, wire, n)) return false;
    uint8_t header[4];
    if (tls_read(c, header, sizeof(header), REPLY_TIMEOUT_MS, false) != (int)sizeof(header)) return false;
    int need = fos_mdc_reply_rest(header);
    if (need < 0 || tls_read(c, rest, (size_t)need, REPLY_TIMEOUT_MS, false) != need) return false;
    return fos_mdc_parse_reply(header, rest, (size_t)need, reply) && reply->command == command;
}

static void ask_text(conn_t *c, uint8_t command, char *out, size_t out_len)
{
    uint8_t rest[FOS_MDC_COMMAND_MAX];
    fos_mdc_reply_t reply;
    out[0] = '\0';
    if (ask(c, command, NULL, 0, rest, &reply)) fos_mdc_text(&reply, out, out_len);
}

static const char *source_name(int source, char out[8])
{
    if (source == FOS_MDC_SOURCE_PHONE) return "phone";
    if (source == FOS_MDC_SOURCE_USB) return "usb";
    if (source < 0) return "unknown";
    snprintf(out, 8, "%u", (unsigned)source % 256u); /* a byte */
    return out;
}

/* The display's content source set to `want`: what it reads afterwards, -1
 * when the display did not answer. */
static int set_source(conn_t *c, uint8_t want)
{
    uint8_t rest[FOS_MDC_COMMAND_MAX];
    fos_mdc_reply_t reply;
    const uint8_t set[2] = {FOS_MDC_CONTENT_SOURCE, want};
    static const uint8_t query = FOS_MDC_CONTENT_SOURCE;
    if (!ask(c, FOS_MDC_CONTENT_DOWNLOAD, set, 2, rest, &reply) || !reply.ack ||
        !ask(c, FOS_MDC_CONTENT_DOWNLOAD, &query, 1, rest, &reply)) {
        return -1;
    }
    int now = fos_mdc_content_source(&reply);
    lock();
    s_status.content_source = now;
    unlock();
    return now;
}

static void log_source(int from, int to, int want)
{
    char a[8], b[8], w[8], line[160];
    snprintf(line, sizeof(line), "{\"event\":\"emdx:source\",\"source\":\"esp32\",\"from\":\"%s\",\"to\":\"%s\",\"wanted\":\"%s\"}",
             source_name(from, a), source_name(to, b), source_name(want, w));
    log_line(line);
}

/* What the display says of itself, and its network standby set as the frame
 * says. Its content source too, when `source_now` is one (the stick: the
 * display has the picture to show at once); a picture over the network sets
 * it after the download (emdx_task). Logged as `emdx:status`. */
static void read_status(conn_t *c, uint8_t standby_wanted, int source_now)
{
    int64_t start = now_ms();
    fos_emdx_status_t s = {.known = true, .battery = -1, .network_standby = -1, .content_source = -1};
    ask_text(c, FOS_MDC_DEVICE_NAME, s.name, sizeof(s.name));
    ask_text(c, FOS_MDC_SERIAL, s.serial, sizeof(s.serial));
    ask_text(c, FOS_MDC_SOFTWARE, s.software, sizeof(s.software));
    uint8_t rest[FOS_MDC_COMMAND_MAX];
    fos_mdc_reply_t reply;
    static const uint8_t battery_query = FOS_MDC_BATTERY_QUERY;
    if (ask(c, FOS_MDC_BATTERY, &battery_query, 1, rest, &reply)) {
        fos_mdc_battery(&reply, &s.battery, &s.plugged_in);
    }
    if (ask(c, FOS_MDC_NETWORK_STANDBY, NULL, 0, rest, &reply)) s.network_standby = fos_mdc_network_standby(&reply);
    if (standby_wanted != FOS_MDC_STANDBY_KEEP && s.network_standby >= 0) {
        uint8_t want = standby_wanted == FOS_MDC_STANDBY_ON ? 1 : 0;
        if (s.network_standby != want) {
            int before = s.network_standby;
            if (ask(c, FOS_MDC_NETWORK_STANDBY, &want, 1, rest, &reply) && reply.ack &&
                ask(c, FOS_MDC_NETWORK_STANDBY, NULL, 0, rest, &reply)) {
                s.network_standby = fos_mdc_network_standby(&reply);
            }
            char line[160];
            snprintf(line, sizeof(line),
                     "{\"event\":\"emdx:standby\",\"source\":\"esp32\",\"from\":\"%s\",\"to\":\"%s\",\"wanted\":\"%s\"}",
                     before ? "on" : "off", s.network_standby == 1 ? "on" : s.network_standby == 0 ? "off" : "unknown",
                     want ? "on" : "off");
            log_line(line);
        }
    }
    static const uint8_t source_query = FOS_MDC_CONTENT_SOURCE;
    if (ask(c, FOS_MDC_CONTENT_DOWNLOAD, &source_query, 1, rest, &reply)) {
        s.content_source = fos_mdc_content_source(&reply);
    }
    s.read_at_s = (uint32_t)(esp_timer_get_time() / 1000000);
    lock();
    s_status = s;
    unlock();
    if (source_now >= 0 && s.content_source >= 0 && s.content_source != source_now) {
        int now = set_source(c, (uint8_t)source_now);
        log_source(s.content_source, now, source_now);
        if (now >= 0) s.content_source = now;
    }
    char line[440];
    char battery[48] = "", source[8];
    if (s.battery >= 0) {
        snprintf(battery, sizeof(battery), ",\"battery\":%d,\"pluggedIn\":%s", s.battery,
                 s.plugged_in ? "true" : "false");
    }
    snprintf(line, sizeof(line),
             "{\"event\":\"emdx:status\",\"source\":\"esp32\",\"name\":\"%s\",\"serial\":\"%s\",\"software\":\"%s\""
             "%s,\"networkStandby\":%s,\"contentSource\":\"%s\",\"ms\":%lld}",
             s.name, s.serial, s.software, battery,
             s.network_standby == 1 ? "true" : s.network_standby == 0 ? "false" : "null",
             source_name(s.content_source, source), (long long)(now_ms() - start));
    log_line(line);
    /* A sample now carries the battery: on the display the board has power
     * only while the display is awake, a few minutes, and the next render's
     * sample would come after it is gone. */
    if (s.battery >= 0) fos_client_sample_metrics();
}

/* ------------------------------------------------------------ the push */

typedef struct {
    const fos_usb_volume_t *volume;
    const char *content;
    size_t content_len;
    char content_path[40];
    char picture_path[40 + FOS_USB_VOLUME_NAME_MAX + 16];
    uint8_t *chunk;
    uint32_t file_bytes;
    char file_name[FOS_USB_VOLUME_NAME_MAX + 16];
    int requests;
    bool served_whole;
    int64_t served_at_ms;
    char display_status[24]; /* the display's word on its download */
    char display_error[96];
} serve_t;

static bool send_all(int fd, const void *bytes, size_t n)
{
    const uint8_t *p = bytes;
    while (n) {
        int k = send(fd, p, n, 0);
        if (k <= 0) return false;
        p += k;
        n -= (size_t)k;
    }
    return true;
}

static void respond(int fd, const char *status, const char *type, uint32_t length, const char *extra)
{
    char head[256];
    int n = snprintf(head, sizeof(head),
                     "HTTP/1.1 %s\r\nContent-Type: %s\r\nContent-Length: %lu\r\n%sConnection: close\r\n\r\n", status,
                     type, (unsigned long)length, extra ? extra : "");
    if (n > 0 && (size_t)n < sizeof(head)) send_all(fd, head, (size_t)n);
}

/* What the display says of its download (firmware 1130.7): the picture's own
 * status, `Successful` once it has it, and an error when there is one. */
static void read_progress(serve_t *s, const char *body)
{
    cJSON *root = cJSON_Parse(body);
    if (!root) return;
    const cJSON *image = cJSON_GetObjectItem(root, "current_image_status");
    const char *status = cJSON_GetStringValue(cJSON_GetObjectItem(image ? image : root, "status"));
    const char *error = cJSON_GetStringValue(cJSON_GetObjectItem(image ? image : root, "error_message"));
    if (!error || !*error) error = cJSON_GetStringValue(cJSON_GetObjectItem(root, "error_message"));
    if (status) fos_mdc_text(&(fos_mdc_reply_t){.ack = true, .payload = (const uint8_t *)status,
                                                .payload_len = (uint8_t)(strlen(status) > 255 ? 255 : strlen(status))},
                             s->display_status, sizeof(s->display_status));
    if (error && *error) {
        fos_mdc_text(&(fos_mdc_reply_t){.ack = true, .payload = (const uint8_t *)error,
                                        .payload_len = (uint8_t)(strlen(error) > 255 ? 255 : strlen(error))},
                     s->display_error, sizeof(s->display_error));
    }
    cJSON_Delete(root);
}

/* One request of the display's, answered and closed. */
static void serve_one(int fd, serve_t *s)
{
    struct timeval tv = {.tv_sec = IO_TIMEOUT_MS / 1000};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    char *head = heap_caps_malloc(HEAD_MAX + BODY_MAX + 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!head) return;
    size_t got = 0;
    char *end = NULL;
    while (got < HEAD_MAX && !end) {
        int k = recv(fd, head + got, HEAD_MAX - got, 0);
        if (k <= 0) break;
        got += (size_t)k;
        head[got] = '\0';
        end = strstr(head, "\r\n\r\n");
    }
    if (!end) {
        free(head);
        return;
    }
    size_t head_len = (size_t)(end - head) + 4;
    char path[sizeof(s->picture_path)], range[48];
    uint32_t body_len = 0;
    int method = fos_mdc_http_request(head, head_len, path, sizeof(path), range, sizeof(range), &body_len);
    if (method == FOS_MDC_HTTP_POST) {
        /* The display's progress, read up to BODY_MAX and answered 200. */
        size_t body = got - head_len;
        memmove(head, head + head_len, body);
        while (body < body_len && body < BODY_MAX) {
            int k = recv(fd, head + body, (body_len < BODY_MAX ? body_len : BODY_MAX) - body, 0);
            if (k <= 0) break;
            body += (size_t)k;
        }
        head[body] = '\0';
        if (strstr(path, "content-transfer-progress")) read_progress(s, head);
        respond(fd, "200 OK", "text/plain", 0, NULL);
        free(head);
        return;
    }
    free(head);
    bool head_only = method == FOS_MDC_HTTP_HEAD;
    if (method == 0) {
        respond(fd, "405 Method Not Allowed", "text/plain", 0, NULL);
        return;
    }
    if (strcmp(path, s->content_path) == 0) {
        respond(fd, "200 OK", "application/json", (uint32_t)s->content_len, NULL);
        if (!head_only) send_all(fd, s->content, s->content_len);
        return;
    }
    if (strcmp(path, s->picture_path) != 0) {
        respond(fd, "404 Not Found", "text/plain", 0, NULL);
        return;
    }
    const fos_usb_volume_t *v = s->volume;
    uint32_t total = v->file_bytes, first = 0, last = total - 1;
    const char *type = v->pic.file ? (strcmp(v->pic.extension, "png") == 0 ? "image/png" : "image/jpeg") : "image/bmp";
    char extra[96] = "Accept-Ranges: bytes\r\n";
    if (range[0] && fos_mdc_byte_range(range, total, &first, &last)) {
        snprintf(extra, sizeof(extra), "Accept-Ranges: bytes\r\nContent-Range: bytes %lu-%lu/%lu\r\n",
                 (unsigned long)first, (unsigned long)last, (unsigned long)total);
        respond(fd, "206 Partial Content", type, last - first + 1, extra);
    } else {
        respond(fd, "200 OK", type, total, extra);
    }
    if (head_only) return;
    s->requests++;
    for (uint32_t at = first; at <= last;) {
        uint32_t n = last - at + 1 < CHUNK ? last - at + 1 : CHUNK;
        fos_usb_volume_file(v, at, s->chunk, n);
        if (!send_all(fd, s->chunk, n)) return;
        at += n;
    }
    if (last == total - 1 && !s->served_whole) {
        s->served_whole = true;
        s->served_at_ms = now_ms();
    }
}

static void hex_token(char *out, size_t bytes)
{
    static const char digits[] = "0123456789abcdef";
    uint8_t random[16];
    esp_fill_random(random, bytes);
    for (size_t i = 0; i < bytes; i++) {
        out[2 * i] = digits[random[i] >> 4];
        out[2 * i + 1] = digits[random[i] & 15];
    }
    out[2 * bytes] = '\0';
}

/* The picture to the display on `c`: a listener of our own for it, the
 * content download command, and the display's downloads served until the
 * picture went out whole. `why` says what failed. */
static bool push(conn_t *c, const picture_t *p, serve_t *s, const char **why)
{
    fos_usb_volume_t *v = heap_caps_calloc(1, sizeof(*v), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    char *content = heap_caps_malloc(1024, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    s->chunk = heap_caps_malloc(CHUNK, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    int listener = -1;
    bool ok = false;
    *why = "no room for the push";
    if (!v || !content || !s->chunk || !c->local_ip[0]) goto done;
    fos_usb_volume_begin(v, &p->pic, NULL, NULL, 0);
    s->volume = v;
    s->file_bytes = v->file_bytes;
    snprintf(s->file_name, sizeof(s->file_name), "%s", v->name);

    listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    struct sockaddr_in addr = {.sin_family = AF_INET, .sin_port = 0, .sin_addr.s_addr = htonl(INADDR_ANY)};
    socklen_t addr_len = sizeof(addr);
    if (listener < 0 || bind(listener, (struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(listener, 2) != 0 ||
        getsockname(listener, (struct sockaddr *)&addr, &addr_len) != 0) {
        *why = "no listener for the display to download from";
        goto done;
    }
    char token[17];
    hex_token(token, 8);
    snprintf(s->content_path, sizeof(s->content_path), "/%s/content.json", token);
    snprintf(s->picture_path, sizeof(s->picture_path), "/%s/%s", token, v->name);
    // "http://" + an IPv4 address + ":" + a port.
    char base[40], picture_url[sizeof(base) + sizeof(s->picture_path)], content_url[sizeof(base) + sizeof(s->content_path)];
    snprintf(base, sizeof(base), "http://%s:%u", c->local_ip, (unsigned)ntohs(addr.sin_port));
    snprintf(picture_url, sizeof(picture_url), "%s%s", base, s->picture_path);
    snprintf(content_url, sizeof(content_url), "%s%s", base, s->content_path);
    uint8_t random[16];
    esp_fill_random(random, sizeof(random));
    char file_id[37], created[24];
    fos_mdc_file_id(random, file_id);
    time_t now = time(NULL);
    struct tm tm;
    gmtime_r(&now, &tm);
    /* Not strftime: it alone would bring newlib's locale tables into the
     * image (about 13 KB). */
    snprintf(created, sizeof(created), "%04u-%02u-%02u %02u:%02u:%02u", (unsigned)(tm.tm_year + 1900) % 10000u,
             (unsigned)(tm.tm_mon + 1) % 100u, (unsigned)tm.tm_mday % 100u, (unsigned)tm.tm_hour % 100u,
             (unsigned)tm.tm_min % 100u, (unsigned)tm.tm_sec % 100u);
    s->content = content;
    s->content_len = fos_mdc_content_json(content, 1024, picture_url, file_id, v->name, v->file_bytes, created);
    uint8_t command[FOS_MDC_COMMAND_MAX];
    size_t command_len = fos_mdc_content_download(content_url, command, sizeof(command));
    if (!s->content_len || !command_len) {
        *why = "the picture's URL is too long for the display";
        goto done;
    }
    if (!tls_write(c, command, command_len)) {
        *why = "the display closed the connection";
        goto done;
    }

    /* The command's answer and the display's downloads come in either order:
     * both are waited for, the answer read a little at a time between them. */
    uint8_t reply[4 + 256];
    size_t reply_got = 0;
    bool acked = false;
    int64_t deadline = now_ms() + SERVE_WINDOW_MS;
    while (now_ms() < deadline) {
        if (!acked) {
            size_t want = reply_got < 4 ? 4 : 4 + (size_t)reply[3] + 1;
            int r = tls_read(c, reply + reply_got, want - reply_got, 20, true);
            if (r == -2) {
                /* The display closed MDC: whether it downloads says how it went. */
                acked = true;
            } else if (r > 0) {
                reply_got += (size_t)r;
                if (reply_got >= 4 && fos_mdc_reply_rest(reply) < 0) {
                    acked = true; /* not a reply that reads: the download decides */
                } else if (reply_got >= 4 && reply_got == 4 + (size_t)reply[3] + 1) {
                    fos_mdc_reply_t answer;
                    if (fos_mdc_parse_reply(reply, reply + 4, reply_got - 4, &answer) &&
                        answer.command == FOS_MDC_CONTENT_DOWNLOAD) {
                        if (!answer.ack) {
                            *why = "the display refused the content download";
                            goto done;
                        }
                        acked = true;
                    } else {
                        reply_got = 0; /* a late answer to an earlier question */
                    }
                }
            }
        }
        if (s->served_whole && (s->display_status[0] && strcmp(s->display_status, "Downloading") != 0)) break;
        if (s->served_whole && now_ms() - s->served_at_ms > PROGRESS_WAIT_MS) break;
        fd_set r;
        FD_ZERO(&r);
        FD_SET(listener, &r);
        struct timeval tv = {.tv_sec = 0, .tv_usec = 100000};
        if (select(listener + 1, &r, NULL, NULL, &tv) > 0) {
            int client = accept(listener, NULL, NULL);
            if (client >= 0) {
                serve_one(client, s);
                close(client);
            }
        }
    }
    if (s->served_whole) {
        ok = true;
    } else {
        *why = acked ? "the display took the command but did not download the picture: can it reach the board?"
                     : "the display did not answer the content download command";
    }

done:
    if (listener >= 0) close(listener);
    free(s->chunk);
    s->chunk = NULL;
    free(content);
    free(v);
    s->volume = NULL;
    s->content = NULL;
    return ok;
}

/* ------------------------------------------------------------ the task */

static bool wifi_up_within(int ms)
{
    int64_t end = now_ms() + ms;
    while (fos_wifi_state() != FOS_WIFI_CONNECTED) {
        if (now_ms() > end) return false;
        vTaskDelay(pdMS_TO_TICKS(500));
    }
    return true;
}

/* Sleeps up to `ms`, or until somebody hands in a picture or asks. */
static void rest_ms(uint32_t ms)
{
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(ms));
}

static void finish_active(void)
{
    lock();
    finished(s_active.pic.number);
    release_picture(&s_active);
    unlock();
}

static void emdx_task(void *arg)
{
    (void)arg;
    conn_t *c = heap_caps_calloc(1, sizeof(conn_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    serve_t *s = heap_caps_calloc(1, sizeof(serve_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    int check_tries = 0;
    uint32_t failed_retry_ms = 0;
    while (c && s) {
        char host[sizeof(s_host)], pin[sizeof(s_pin)];
        lock();
        /* The newest picture goes first: one not yet sent is given up for it. */
        if (s_pending.set) {
            if (s_active.set) {
                finished(s_active.pic.number);
                release_picture(&s_active);
            }
            s_active = s_pending;
            memset(&s_pending, 0, sizeof(s_pending));
            s_active.pic.name = s_active.name;
            s_active.pic.extension = s_active.extension;
            s_active.pic.folder = "";
            failed_retry_ms = 0;
        }
        bool picture = s_active.set;
        bool check = s_check_wanted;
        s_check_wanted = false;
        memcpy(host, s_host, sizeof(host));
        memcpy(pin, s_pin, sizeof(pin));
        uint8_t standby = s_standby_wanted;
        bool via_network = s_via_network;
        if (!picture && !check && check_tries == 0) {
            s_task = NULL;
            unlock();
            break;
        }
        unlock();
        if (check) check_tries = CHECK_TRIES;
        if (!host[0] || !pin[0]) {
            if (picture) finish_active();
            check_tries = 0;
            continue;
        }

        if (!wifi_up_within(WIFI_WAIT_MS)) {
            if (picture && s_active.waited_for) finish_active();
            if (!picture) check_tries = 0;
            continue;
        }
        const char *why = NULL;
        open_result_t opened = conn_open(c, host, pin, &why);
        if (opened != OPEN_OK) {
            if (picture) {
                lock();
                uint32_t number = s_active.pic.number;
                bool say = !s_active.said_waiting || opened != OPEN_ASLEEP;
                s_active.said_waiting = true;
                s_active.tries++;
                bool waited_for = s_active.waited_for;
                unlock();
                if (say) {
                    char line[256];
                    snprintf(line, sizeof(line),
                             "{\"event\":\"%s\",\"source\":\"esp32\",\"picture\":%lu,\"error\":\"%s\"}",
                             opened == OPEN_ASLEEP ? "emdx:waiting" : "emdx:error", (unsigned long)number, why);
                    log_line(line);
                }
                /* The panel buffer cannot wait: the next render tries again. */
                if (waited_for) {
                    finish_active();
                    continue;
                }
                if (opened == OPEN_ASLEEP) {
                    rest_ms(ASLEEP_RETRY_MS);
                } else {
                    failed_retry_ms = failed_retry_ms ? failed_retry_ms * 2 : ASLEEP_RETRY_MS;
                    if (failed_retry_ms > FAILED_RETRY_MAX_MS) failed_retry_ms = FAILED_RETRY_MAX_MS;
                    rest_ms(failed_retry_ms);
                }
            } else {
                if (opened != OPEN_ASLEEP || check_tries == 1) log_error("connect", why);
                check_tries = opened == OPEN_ASLEEP && check_tries > 1 ? check_tries - 1 : 0;
                if (check_tries) rest_ms(CHECK_RETRY_MS);
            }
            continue;
        }
        check_tries = 0;
        read_status(c, standby, via_network ? -1 : FOS_MDC_SOURCE_USB);
        if (picture) {
            memset(s, 0, sizeof(*s));
            int64_t start = now_ms();
            lock();
            picture_t active = s_active; /* the task's while it sends: show() only touches pending */
            unlock();
            active.pic.name = active.name;
            active.pic.extension = active.extension;
            active.pic.folder = "";
            bool sent = push(c, &active, s, &why);
            char line[400];
            if (sent) {
                snprintf(line, sizeof(line),
                         "{\"event\":\"emdx:pushed\",\"source\":\"esp32\",\"picture\":%lu,\"name\":\"%s\",\"bytes\":%lu,"
                         "\"ms\":%lld,\"requests\":%d,\"waitedSeconds\":%lld,\"display\":\"%s\",\"displayError\":\"%s\"}",
                         (unsigned long)active.pic.number, s->file_name, (unsigned long)s->file_bytes,
                         (long long)(now_ms() - start),
                         s->requests, (long long)((esp_timer_get_time() - active.since_us) / 1000000),
                         s->display_status, s->display_error);
                log_line(line);
                finish_active();
                /* The display plays its content source alone and kept the
                 * picture whatever that is: on Phone it shows. Set after
                 * the download, so the switch shows this picture and not
                 * the one before it. The display may have closed MDC by
                 * now: then once more on a new connection. */
                lock();
                int had = s_status.content_source;
                unlock();
                if (had >= 0 && had != FOS_MDC_SOURCE_PHONE) {
                    int now = set_source(c, FOS_MDC_SOURCE_PHONE);
                    if (now < 0) {
                        conn_close(c);
                        if (conn_open(c, host, pin, &why) == OPEN_OK) now = set_source(c, FOS_MDC_SOURCE_PHONE);
                    }
                    log_source(had, now, FOS_MDC_SOURCE_PHONE);
                }
            } else {
                snprintf(line, sizeof(line),
                         "{\"event\":\"emdx:error\",\"source\":\"esp32\",\"step\":\"push\",\"picture\":%lu,"
                         "\"error\":\"%s\"}",
                         (unsigned long)active.pic.number, why);
                log_line(line);
                if (active.waited_for) {
                    finish_active();
                } else {
                    failed_retry_ms = failed_retry_ms ? failed_retry_ms * 2 : ASLEEP_RETRY_MS;
                    if (failed_retry_ms > FAILED_RETRY_MAX_MS) failed_retry_ms = FAILED_RETRY_MAX_MS;
                    conn_close(c);
                    rest_ms(failed_retry_ms);
                    continue;
                }
            }
        }
        conn_close(c);
    }
    free(c);
    free(s);
    if (!c || !s) {
        lock();
        s_task = NULL;
        unlock();
    }
    vTaskDelete(NULL);
}

/* The task, made if it is not there; told there is work if it is. */
static void wake_task(void)
{
    lock();
    if (s_task) {
        xTaskNotifyGive(s_task);
    } else if (xTaskCreate(emdx_task, "fos_emdx", TASK_STACK, NULL, 4, &s_task) != pdPASS) {
        s_task = NULL;
        ESP_LOGE(TAG, "no room for the display's task");
    }
    unlock();
}

/* ------------------------------------------------------------ the API */

void fos_emdx_config_changed(void)
{
    if (!s_lock) s_lock = xSemaphoreCreateMutex();
    if (!s_lock) return;
    const fos_config_t *config = fos_config();
    bool named = fos_mdc_host_ok(config->emdx_host) && fos_mdc_pin_ok(config->emdx_pin);
    if (!named && (config->emdx_host[0] || config->emdx_pin[0])) {
        log_error("settings", !fos_mdc_host_ok(config->emdx_host) ? "emdx_host is no address or host name"
                              : !config->emdx_pin[0]                ? "emdx_pin is not set"
                                                                    : "emdx_pin is not 1 to 16 digits");
    } else if (!named && config->picture_via == FOS_PICTURE_VIA_NETWORK) {
        log_error("settings", "picture_via is network, and no display is named (emdx_host, emdx_pin)");
    }
    lock();
    snprintf(s_host, sizeof(s_host), "%s", named ? config->emdx_host : "");
    snprintf(s_pin, sizeof(s_pin), "%s", named ? config->emdx_pin : "");
    s_standby_wanted = config->emdx_standby;
    s_via_network = config->picture_via == FOS_PICTURE_VIA_NETWORK;
    s_check_wanted = named;
    unlock();
    if (named) wake_task();
}

bool fos_emdx_configured(void)
{
    if (!s_lock) return false;
    lock();
    bool named = s_host[0] && s_pin[0];
    unlock();
    return named;
}

void fos_emdx_check(void)
{
    if (!fos_emdx_configured()) return;
    lock();
    s_check_wanted = true;
    unlock();
    wake_task();
}

bool fos_emdx_status(fos_emdx_status_t *out)
{
    if (!s_lock || !out) return false;
    lock();
    *out = s_status;
    unlock();
    return out->known;
}

bool fos_emdx_show(const fos_usb_picture_t *pic, uint8_t *owned, void (*release)(void *), bool wait)
{
    if (!pic || !fos_emdx_configured()) return false;
    lock();
    /* A picture that never went out: this one goes in its place. */
    if (s_pending.set) {
        finished(s_pending.pic.number);
        release_picture(&s_pending);
    }
    s_pending.set = true;
    s_pending.pic = *pic;
    snprintf(s_pending.name, sizeof(s_pending.name), "%s", pic->name ? pic->name : FOS_USB_VOLUME_FILE_DEFAULT);
    snprintf(s_pending.extension, sizeof(s_pending.extension), "%s",
             pic->extension && *pic->extension ? pic->extension : "png");
    s_pending.owned = owned;
    s_pending.release = release;
    s_pending.waited_for = wait;
    s_pending.since_us = esp_timer_get_time();
    uint32_t number = pic->number;
    unlock();
    wake_task();
    if (!wait) return true;
    /* The panel buffer is the canvas: nothing draws into it until the
     * display has it, or it was given up. */
    int64_t end = esp_timer_get_time() + (int64_t)(WIFI_WAIT_MS + IO_TIMEOUT_MS * 2 + SERVE_WINDOW_MS + 10000) * 1000;
    while (s_finished < number && esp_timer_get_time() < end) vTaskDelay(pdMS_TO_TICKS(100));
    return true;
}

#else /* only an ESP32-S3 has the USB disk panel this serves */

void fos_emdx_config_changed(void) {}
bool fos_emdx_configured(void)
{
    return false;
}
void fos_emdx_check(void) {}
bool fos_emdx_status(fos_emdx_status_t *out)
{
    if (out) memset(out, 0, sizeof(*out));
    return false;
}
bool fos_emdx_show(const fos_usb_picture_t *pic, uint8_t *owned, void (*release)(void *), bool wait)
{
    (void)pic;
    (void)owned;
    (void)release;
    (void)wait;
    return false;
}

#endif
