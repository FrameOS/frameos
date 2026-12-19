/*
 * Samsung MDC, the part with no network: what a Samsung EMDX color e-paper
 * display (the 32" EM32DX, the 13" EM13DX) is sent over TCP 1515 and what it
 * answers, and the one-picture schedule it downloads (docs/samsung-emdx.md
 * on the board, fos_emdx.c the network around it). The same protocol as the
 * Linux driver (frameos/src/drivers/samsungEmdx/samsungEmdx.nim) and the
 * backend's port (backend/app/utils/samsung_mdc.py): keep the three alike.
 *
 * A command is `AA <command> <id> <len> <data> <checksum>`, the checksum the
 * byte sum after the header, mod 256. A reply is `AA FF <id> <len> <A|N>
 * <command> <payload> <checksum>`. Host-tested: main/tests/test_fos_mdc.c.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define FOS_MDC_PORT 1515
#define FOS_MDC_GREETING "MDCSTART<<TLS>>"
#define FOS_MDC_AUTH_PASS "MDCAUTH<<PASS>>"
/* Both the greeting and the answer to the PIN are 15 bytes; a refusal goes
 * on with its code (`MDCAUTH<<FAIL:0x01>>`). */
#define FOS_MDC_BANNER_LEN 15
#define FOS_MDC_AUTH_ANSWER_MAX 24

#define FOS_MDC_SERIAL 0x0B
#define FOS_MDC_SOFTWARE 0x0E
#define FOS_MDC_BATTERY 0x1B /* with the subcommand FOS_MDC_BATTERY_QUERY */
#define FOS_MDC_BATTERY_QUERY 0x73
#define FOS_MDC_DEVICE_NAME 0x67
#define FOS_MDC_NETWORK_STANDBY 0xB5
#define FOS_MDC_CONTENT_DOWNLOAD 0xC7
/* The display's content source, a subcommand of 0xC7 (Samsung's "launcher
 * play via"): what the E-Paper app calls Content source, Phone, USB, Samsung
 * VXT or Custom. The display plays that source alone. A picture sent over
 * the network to a display on USB is downloaded, said `Successful` and kept,
 * and shows once the source is Phone. Read and set on an EM32DX, software
 * 1130.7 (2026-12-19): USB is 3, Phone 4. */
#define FOS_MDC_CONTENT_SOURCE 0x81
#define FOS_MDC_SOURCE_USB 3
#define FOS_MDC_SOURCE_PHONE 4

/* A command is 5 bytes and its data; a reply's data is 255 bytes at most. */
#define FOS_MDC_COMMAND_MAX (5 + 255)
/* The longest content URL the download command carries (its length is one
 * byte after the subcommand's two, inside 255 of data). */
#define FOS_MDC_URL_MAX 252

typedef struct {
    bool ack;
    uint8_t command;          /* the command answered */
    const uint8_t *payload;   /* in the caller's buffer */
    uint8_t payload_len;
} fos_mdc_reply_t;

typedef enum {
    FOS_MDC_AUTH_OK = 0,
    FOS_MDC_AUTH_BAD_PIN,  /* MDCAUTH<<FAIL:0x01>> */
    FOS_MDC_AUTH_BLOCKED,  /* MDCAUTH<<FAIL:0x02>>: too many wrong PINs */
    FOS_MDC_AUTH_REFUSED,  /* another failure */
    FOS_MDC_AUTH_UNKNOWN,  /* not an answer to a PIN */
} fos_mdc_auth_t;

/* What the display's network does while it sleeps (MDC 0xB5): `keep` asks
 * nothing of it, `off` lets its Wi-Fi go with its sleep, `on` keeps it. */
#define FOS_MDC_STANDBY_KEEP 0
#define FOS_MDC_STANDBY_OFF 1
#define FOS_MDC_STANDBY_ON 2

/* `out` gets the command (`len` bytes of `data`); returns its length, or 0
 * when `out_len` is too small. */
size_t fos_mdc_command(uint8_t command, const uint8_t *data, uint8_t len, uint8_t *out, size_t out_len);
/* `AA C7 00 <len> 53 80 <url len> <url> <checksum>`; 0 when the URL is
 * empty, longer than FOS_MDC_URL_MAX or not plain ASCII. */
size_t fos_mdc_content_download(const char *url, uint8_t *out, size_t out_len);

/* The bytes after a reply's 4-byte header (its data and checksum), or -1
 * when the header is no reply's. */
int fos_mdc_reply_rest(const uint8_t header[4]);
/* A whole reply: false when it does not read (a cut, a bad checksum, neither
 * ACK nor NAK). `out->payload` points into `rest`. */
bool fos_mdc_parse_reply(const uint8_t header[4], const uint8_t *rest, size_t rest_len, fos_mdc_reply_t *out);

/* The battery's answer (`73 ?? warning ?? percent ?? power`, power 2 on the
 * charger): an EM32DX answered `73 00 01 01 1D 02 02` on its charger (29 %)
 * and `73 00 01 01 59 02 00` off it (89 %). False when it is not one. */
bool fos_mdc_battery(const fos_mdc_reply_t *reply, int *percent, bool *plugged_in);
/* A text answer (serial, software, device name) as printable ASCII with no
 * quote or backslash, so it goes into a JSON string as it is. */
void fos_mdc_text(const fos_mdc_reply_t *reply, char *out, size_t out_len);
/* Network standby's answer: 0 off, 1 on, -1 not known. */
int fos_mdc_network_standby(const fos_mdc_reply_t *reply);
/* The content source's answer (`81 <source>`), -1 when it is not one. */
int fos_mdc_content_source(const fos_mdc_reply_t *reply);

/* What the answer to the PIN means: `answer` as read, the 15-byte banner
 * and whatever came after it. */
fos_mdc_auth_t fos_mdc_auth_answer(const char *answer, size_t len);
/* A PIN the display could take: 1 to 16 ASCII digits. */
bool fos_mdc_pin_ok(const char *pin);
/* An address to reach the display at: an IPv4 address or a host name, no
 * port, no scheme, 63 bytes at most. */
bool fos_mdc_host_ok(const char *host);

/* The schedule Samsung's E-Paper app hands the display: one picture, shown
 * from 1970 to 2999 (samsung_mdc.py `content_json`, slashes escaped as the
 * app writes them). `file_id` an upper-case UUID, `created` the time as
 * "YYYY-MM-DD HH:MM:SS". Returns its length, 0 when `out` is too small or an
 * argument holds a quote or a backslash. */
size_t fos_mdc_content_json(char *out, size_t out_len, const char *image_url, const char *file_id,
                            const char *file_name, uint32_t file_size, const char *created);
/* An upper-case UUID v4 from 16 random bytes, into 37 bytes of `out`. */
void fos_mdc_file_id(const uint8_t random[16], char out[37]);

/* What the display asked the one-push listener (fos_emdx.c): the request's
 * head up to its blank line. A GET or a HEAD of the picture or its schedule,
 * or a POST of how its download goes (firmware 1130.7 posts JSON to
 * `/content-transfer-progress` on the picture's server: `status`
 * Downloading or Successful, `progress`, `error_message`). Returns the
 * method, 0 for anything else; `path` its path without a query, `range` its
 * Range header's value ("" for none), `*content_length` its body's (0 none). */
#define FOS_MDC_HTTP_GET 1
#define FOS_MDC_HTTP_HEAD 2
#define FOS_MDC_HTTP_POST 3
int fos_mdc_http_request(const char *head, size_t len, char *path, size_t path_len, char *range, size_t range_len,
                         uint32_t *content_length);
/* One `bytes=a-b`, `bytes=a-` or `bytes=-n` of a `total`-byte body as its
 * first and last byte (samsung_mdc.py `parse_byte_range`); false for none,
 * several, or one past the end: the whole body is sent then. */
bool fos_mdc_byte_range(const char *value, uint32_t total, uint32_t *first, uint32_t *last);
