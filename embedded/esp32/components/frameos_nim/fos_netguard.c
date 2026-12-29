/*
 * Private-network egress policy for scene HTTP — see fos_netguard.h for what
 * this is for and why it exists on cloud-managed frames.
 *
 * Deliberately log-free and IDF-free apart from the FreeRTOS spinlock and the
 * getaddrinfo() in fos_netguard_url_allowed(): the callers own the ESP_LOGW,
 * and everything that decides "private or not" is plain C over strings so
 * main/tests/test_fos_netguard.c can compile this exact file with cc and run
 * the whole classifier on a laptop.
 */

/* getaddrinfo() and struct addrinfo are POSIX, not C11. glibc keys its POSIX
 * declarations off the feature-test macros and switches them all off when
 * __STRICT_ANSI__ is set, which -std=c11 does — so the host test build sees
 * netdb.h as an effectively empty header and fails with a pile of "undefined
 * type 'struct addrinfo'". macOS and lwIP declare them unconditionally, which
 * is precisely why this compiled on a laptop and broke on CI.
 *
 * Scoped to strict mode so the IDF build (gnu17, newlib) is untouched: asking
 * newlib for POSIX-only would narrow what it exposes, not widen it. Must come
 * before every #include — feature-test macros are read as the first system
 * header is parsed. */
#if defined(__STRICT_ANSI__) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200112L
#endif

#include "fos_netguard.h"

#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>

#include <netdb.h>
#include <netinet/in.h>
#include <sys/socket.h>

#ifdef ESP_PLATFORM
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/err.h"
#include "lwip/ip_addr.h"
#include "sdkconfig.h"
/* Without the hook a pin is held and never consulted, and the connect
 * resolves the name a second time: the rebinding hole, silently back. */
#if !defined(CONFIG_LWIP_HOOK_NETCONN_EXT_RESOLVE_CUSTOM)
#error "fos_netguard needs CONFIG_LWIP_HOOK_NETCONN_EXT_RESOLVE_CUSTOM=y (sdkconfig.defaults); a stale sdkconfig overrides it, delete it"
#endif
/* The policy is written by the cloud task and read by whichever task is
 * rendering, so the two words below need a lock. A spinlock rather than a
 * mutex because it is statically initialised: there is no init call to forget,
 * and a reader that runs before the cloud task ever starts still sees a
 * consistent (policy-off) state. The critical sections hold nothing but a few
 * short strcasecmp()s. */
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;
#define NETGUARD_LOCK() portENTER_CRITICAL(&s_lock)
#define NETGUARD_UNLOCK() portEXIT_CRITICAL(&s_lock)
#else
#include <time.h>
#define NETGUARD_LOCK() ((void)0)
#define NETGUARD_UNLOCK() ((void)0)
#endif

typedef struct {
    char host[FOS_NETGUARD_EXEMPT_HOST_LEN];
    int port; /* <= 0 = any port on this host */
} netguard_exempt_t;

static bool s_block_local = false;
static netguard_exempt_t s_exempt[FOS_NETGUARD_EXEMPT_MAX];
static size_t s_exempt_count = 0;

/* ------------------------------------------------------------- IP literals */

/* Strict dotted-quad: exactly four decimal fields, each 0..255, no leading
 * zeros. Anything else fails to parse, and every caller reads a parse failure
 * as "private".
 *
 * Rejecting leading zeros is stricter than the Nim classifier
 * (isPrivateNetworkAddress accepts them as decimal) and that difference closes
 * a hole rather than adding pedantry. lwIP turns host strings into addresses
 * with ip4addr_aton(), which has inet_aton() semantics: a leading 0 is octal
 * and a leading 0x is hex. "0177.0.0.1" read as decimal is 177.0.0.1 (public)
 * but lwIP connects it to 127.0.0.1 (loopback). Refusing the ambiguous forms
 * classifies them as private instead of handing out that mismatch. The 0x
 * forms contain letters, so they take the hostname path and get caught by the
 * resolved-address check. */
static bool parse_ipv4(const char *s, uint8_t out[4])
{
    if (s == NULL) return false;
    for (int field = 0; field < 4; field++) {
        if (field > 0) {
            if (*s != '.') return false;
            s++;
        }
        if (*s < '0' || *s > '9') return false;
        const bool leading_zero = (*s == '0');
        unsigned value = 0;
        int digits = 0;
        while (*s >= '0' && *s <= '9') {
            value = value * 10u + (unsigned)(*s - '0');
            digits++;
            if (value > 255u || digits > 3) return false;
            s++;
        }
        if (leading_zero && digits > 1) return false;
        out[field] = (uint8_t)value;
    }
    return *s == '\0';
}

static int hex_value(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* RFC 4291 textual IPv6, brackets already stripped: hex groups, at most one
 * "::" run, an optional trailing dotted quad. No zone id ("fe80::1%eth0")
 * — that fails to parse, which means private, which is right for a
 * link-local address anyway. */
static bool parse_ipv6(const char *s, uint8_t out[16])
{
    uint8_t buf[16];
    int pos = 0;  /* bytes written so far */
    int gap = -1; /* byte offset where "::" stood, -1 = no "::" seen */

    if (s == NULL || *s == '\0') return false;
    memset(buf, 0, sizeof(buf));

    if (s[0] == ':') {
        if (s[1] != ':') return false; /* a single leading colon is invalid */
        s += 2;
        gap = 0;
        if (*s == '\0') { /* "::" — the unspecified address */
            memcpy(out, buf, sizeof(buf));
            return true;
        }
    }

    while (*s != '\0') {
        /* A dotted quad is only an IPv4 tail when no colon precedes its dot;
         * in "ffff:127.0.0.1" the '.' belongs to the *next* element. */
        const char *dot = strchr(s, '.');
        const char *colon = strchr(s, ':');
        if (dot != NULL && (colon == NULL || dot < colon)) {
            uint8_t quad[4];
            if (pos + 4 > 16) return false;
            if (!parse_ipv4(s, quad)) return false;
            memcpy(buf + pos, quad, sizeof(quad));
            pos += 4;
            break; /* parse_ipv4 only succeeds on a whole string */
        }

        unsigned group = 0;
        int digits = 0;
        while (hex_value(*s) >= 0) {
            group = group * 16u + (unsigned)hex_value(*s);
            digits++;
            if (digits > 4) return false;
            s++;
        }
        if (digits == 0) return false;
        if (pos + 2 > 16) return false;
        buf[pos++] = (uint8_t)(group >> 8);
        buf[pos++] = (uint8_t)(group & 0xffu);

        if (*s == '\0') break;
        if (*s != ':') return false; /* zone ids, prefix lengths, junk */
        s++;
        if (*s == ':') { /* the "::" run */
            if (gap >= 0) return false; /* only one is allowed */
            gap = pos;
            s++;
            if (*s == '\0') break;
        } else if (*s == '\0') {
            return false; /* a trailing single colon */
        }
    }

    if (gap < 0) {
        if (pos != 16) return false;
    } else {
        if (pos >= 16) return false; /* "::" has to stand for something */
        const size_t tail = (size_t)(pos - gap);
        memmove(buf + 16 - tail, buf + gap, tail);
        memset(buf + gap, 0, 16 - tail - (size_t)gap);
    }
    memcpy(out, buf, sizeof(buf));
    return true;
}

/* The IPv4 half of the Nim isPrivateNetworkAddress, byte for byte. */
static bool ipv4_is_private(const uint8_t b[4])
{
    if (b[0] == 0) return true;                                /* 0/8, incl. unspecified */
    if (b[0] == 10) return true;                               /* 10/8 */
    if (b[0] == 100 && (b[1] & 0xc0u) == 64) return true;      /* 100.64/10 CGNAT */
    if (b[0] == 127) return true;                              /* loopback */
    if (b[0] == 169 && b[1] == 254) return true;               /* link-local */
    if (b[0] == 172 && (b[1] & 0xf0u) == 16) return true;      /* 172.16/12 */
    if (b[0] == 192 && b[1] == 0 && b[2] == 0) return true;    /* 192.0.0.0/24 */
    if (b[0] == 192 && b[1] == 168) return true;               /* 192.168/16 */
    if (b[0] == 198 && (b[1] & 0xfeu) == 18) return true;      /* 198.18/15 benchmarking */
    if ((b[0] & 0xf0u) == 224) return true;                    /* 224/4 multicast */
    if (b[0] >= 240) return true;                              /* 240/4, incl. broadcast */
    return false;
}

static bool ipv6_is_private(const uint8_t b[16])
{
    /* ::ffff:a.b.c.d (IPv4-mapped) and ::a.b.c.d (the deprecated
     * IPv4-compatible form, which carries no ffff marker at all): both hold an
     * IPv4 address in the low 32 bits, so classify that instead. Missing the
     * second form is what once let ::127.0.0.1 through as "public". */
    bool zero_prefix = true;
    for (int i = 0; i < 10; i++) {
        if (b[i] != 0) zero_prefix = false;
    }
    const bool embeds_ipv4 = zero_prefix &&
        ((b[10] == 0xff && b[11] == 0xff) || (b[10] == 0 && b[11] == 0));

    /* :: and ::1 come first: they are the unspecified/loopback addresses, not
     * an embedded 0.0.0.x. */
    bool all_zero = true;
    for (int i = 0; i < 15; i++) {
        if (b[i] != 0) all_zero = false;
    }
    if (all_zero && b[15] <= 1) return true;

    if (embeds_ipv4) return ipv4_is_private(b + 12);

    /* 64:ff9b::/96 — the well-known NAT64 prefix, another wrapper around an
     * IPv4 destination. */
    bool nat64 = b[0] == 0 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b;
    for (int i = 4; nat64 && i < 12; i++) {
        if (b[i] != 0) nat64 = false;
    }
    if (nat64) return ipv4_is_private(b + 12);

    /* As the Pi's isPrivateNetworkAddress: 64:ff9b:1::/48 is a network's own
     * NAT64, 2002::/16 (6to4) an IPv4 network's address behind it. */
    if (b[0] == 0 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b && b[4] == 0 && b[5] == 1) return true;
    if (b[0] == 0x20 && b[1] == 0x02) return ipv4_is_private(b + 2);

    if ((b[0] & 0xfeu) == 0xfc) return true;                   /* fc00::/7 ULA */
    if (b[0] == 0xfe && (b[1] & 0x80u) != 0) return true;      /* fe80::/10 link-local, fec0::/10 site-local */
    if (b[0] == 0xff) return true;                             /* ff00::/8 multicast */
    return false;
}

bool fos_netguard_is_private_ip(const char *ip)
{
    uint8_t v4[4];
    uint8_t v6[16];

    if (ip == NULL || ip[0] == '\0') return true;
    if (parse_ipv4(ip, v4)) return ipv4_is_private(v4);
    if (parse_ipv6(ip, v6)) return ipv6_is_private(v6);
    return true; /* unparseable: fail closed, see the header */
}

/* ------------------------------------------------------------------- policy */

void fos_netguard_set_policy(bool block_local)
{
    NETGUARD_LOCK();
    s_block_local = block_local;
    NETGUARD_UNLOCK();
}

bool fos_netguard_policy_active(void)
{
    NETGUARD_LOCK();
    const bool active = s_block_local;
    NETGUARD_UNLOCK();
    return active;
}

void fos_netguard_clear_exempt(void)
{
    NETGUARD_LOCK();
    s_exempt_count = 0;
    NETGUARD_UNLOCK();
}

bool fos_netguard_set_exempt(const char *host, int port)
{
    if (host == NULL || host[0] == '\0') return false;
    if (strlen(host) >= sizeof(s_exempt[0].host)) return false;

    bool stored = false;
    NETGUARD_LOCK();
    if (s_exempt_count < FOS_NETGUARD_EXEMPT_MAX) {
        /* Lowercased on the way in, like the native build's exempt list, so
         * the hot path only ever does one case-insensitive compare. */
        char *dst = s_exempt[s_exempt_count].host;
        size_t i = 0;
        for (; host[i] != '\0'; i++) {
            const char c = host[i];
            dst[i] = (c >= 'A' && c <= 'Z') ? (char)(c - 'A' + 'a') : c;
        }
        dst[i] = '\0';
        s_exempt[s_exempt_count].port = port;
        s_exempt_count++;
        stored = true;
    }
    NETGUARD_UNLOCK();
    return stored;
}

static bool exempt_match(const char *host, int port)
{
    bool match = false;
    NETGUARD_LOCK();
    for (size_t i = 0; i < s_exempt_count && !match; i++) {
        if (s_exempt[i].port > 0 && s_exempt[i].port != port) continue;
        if (strcasecmp(s_exempt[i].host, host) == 0) match = true;
    }
    NETGUARD_UNLOCK();
    return match;
}

/* ---------------------------------------------------------------- URL parse */

bool fos_netguard_parse_url(const char *url, char *host, size_t host_len, int *port)
{
    if (host == NULL || host_len == 0 || port == NULL) return false;
    host[0] = '\0';
    *port = 0;
    if (url == NULL) return false;

    int default_port;
    const char *rest;
    if (strncasecmp(url, "https://", 8) == 0) {
        default_port = 443;
        rest = url + 8;
    } else if (strncasecmp(url, "http://", 7) == 0) {
        default_port = 80;
        rest = url + 7;
    } else {
        /* Not a scheme this guard understands. The caller blocks rather than
         * waving it through: an unknown scheme is exactly the shape a bypass
         * attempt takes, and esp_http_client would refuse it anyway. */
        return false;
    }

    const char *authority = rest;
    size_t authority_len = strcspn(rest, "/?#");

    /* Userinfo is the classic parser trap: in http://example.com@192.168.1.1/
     * the host is the LAN address, not example.com. Split on the LAST '@' in
     * the authority — a password may legitimately contain one. */
    for (size_t i = authority_len; i > 0; i--) {
        if (authority[i - 1] == '@') {
            authority += i;
            authority_len -= i;
            break;
        }
    }
    if (authority_len == 0) return false;

    const char *host_start;
    size_t host_chars;
    const char *port_str = NULL;
    size_t port_chars = 0;

    if (authority[0] == '[') {
        const char *close = memchr(authority, ']', authority_len);
        if (close == NULL) return false;
        host_start = authority + 1;
        host_chars = (size_t)(close - host_start);
        const size_t after = (size_t)(close + 1 - authority);
        if (after < authority_len) {
            if (authority[after] != ':') return false;
            port_str = authority + after + 1;
            port_chars = authority_len - after - 1;
        }
    } else {
        const char *colon = memchr(authority, ':', authority_len);
        host_start = authority;
        if (colon != NULL) {
            host_chars = (size_t)(colon - authority);
            port_str = colon + 1;
            port_chars = authority_len - host_chars - 1;
            /* A second colon means an unbracketed IPv6 literal (illegal in a
             * URL) or junk. Either way this is not a URL to guess about. */
            if (memchr(port_str, ':', port_chars) != NULL) return false;
        } else {
            host_chars = authority_len;
        }
    }
    if (host_chars == 0 || host_chars >= host_len) return false;

    int value = default_port;
    if (port_str != NULL && port_chars > 0) { /* "host:" is the default port */
        if (port_chars > 5) return false;
        value = 0;
        for (size_t i = 0; i < port_chars; i++) {
            if (port_str[i] < '0' || port_str[i] > '9') return false;
            value = value * 10 + (port_str[i] - '0');
        }
        if (value < 1 || value > 65535) return false;
    }

    memcpy(host, host_start, host_chars);
    host[host_chars] = '\0';
    *port = value;
    return true;
}

/* ------------------------------------------------------------ log redaction */

static bool origin_scheme_char(char c)
{
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
           c == '+' || c == '-' || c == '.';
}

/* A registered name: letters, digits, "-._~", percent-encoding and raw UTF-8
 * (IDN). Anything else means the "host" is not one, and it is not shown. */
static bool origin_host_char(unsigned char c)
{
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
           c == '-' || c == '.' || c == '_' || c == '~' || c == '%' || c >= 0x80;
}

static bool origin_ipv6_char(char c)
{
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F') ||
           c == ':' || c == '.';
}

static void origin_append(char *out, size_t out_len, size_t *pos, const char *s, size_t n, bool lower)
{
    for (size_t i = 0; i < n && *pos + 1 < out_len; i++) {
        char c = s[i];
        if (lower && c >= 'A' && c <= 'Z') c = (char)(c - 'A' + 'a');
        out[(*pos)++] = c;
    }
    out[*pos] = '\0';
}

static bool url_origin(const char *url, char *out, size_t out_len)
{
    if (url == NULL) return false;
    const char *mark = strstr(url, "://");
    if (mark == NULL || mark == url ||
        !((url[0] >= 'a' && url[0] <= 'z') || (url[0] >= 'A' && url[0] <= 'Z'))) return false;
    for (const char *p = url; p < mark; p++) {
        if (!origin_scheme_char(*p)) return false;
    }

    const char *authority = mark + 3;
    size_t authority_len = strcspn(authority, "/?#\\");
    /* Userinfo ends at the LAST '@', as in fos_netguard_parse_url. */
    for (size_t i = authority_len; i > 0; i--) {
        if (authority[i - 1] == '@') {
            authority += i;
            authority_len -= i;
            break;
        }
    }

    size_t host_chars;
    const char *port_str = NULL;
    size_t port_chars = 0;
    if (authority_len > 0 && authority[0] == '[') {
        const char *close = memchr(authority, ']', authority_len);
        if (close == NULL || close - authority < 2) return false;
        for (const char *p = authority + 1; p < close; p++) {
            if (!origin_ipv6_char(*p)) return false;
        }
        host_chars = (size_t)(close + 1 - authority);
        if (host_chars < authority_len) {
            if (authority[host_chars] != ':') return false;
            port_str = authority + host_chars + 1;
            port_chars = authority_len - host_chars - 1;
        }
    } else {
        const char *colon = memchr(authority, ':', authority_len);
        host_chars = colon != NULL ? (size_t)(colon - authority) : authority_len;
        if (colon != NULL) {
            port_str = colon + 1;
            port_chars = authority_len - host_chars - 1;
        }
        if (host_chars == 0) return false;
        for (size_t i = 0; i < host_chars; i++) {
            if (!origin_host_char((unsigned char)authority[i])) return false;
        }
    }
    if (port_chars > 5) return false;
    for (size_t i = 0; i < port_chars; i++) {
        if (port_str[i] < '0' || port_str[i] > '9') return false;
    }

    size_t pos = 0;
    origin_append(out, out_len, &pos, url, (size_t)(mark - url), true);
    origin_append(out, out_len, &pos, "://", 3, false);
    origin_append(out, out_len, &pos, authority, host_chars, true);
    if (port_chars > 0) {
        origin_append(out, out_len, &pos, ":", 1, false);
        origin_append(out, out_len, &pos, port_str, port_chars, false);
    }
    return true;
}

void fos_netguard_url_origin(const char *url, char *out, size_t out_len)
{
    if (out == NULL || out_len == 0) return;
    out[0] = '\0';
    if (!url_origin(url, out, out_len)) {
        size_t pos = 0;
        origin_append(out, out_len, &pos, FOS_NETGUARD_INVALID_URL,
                      sizeof(FOS_NETGUARD_INVALID_URL) - 1, false);
    }
}

/* ------------------------------------------------------------- the decision */

/* Does this host consist only of digits and dots? Such a string is never a
 * DNS name in practice, and if the strict parser above rejected it the two
 * sides disagree about what it means (see parse_ipv4). Private, then. */
static bool looks_numeric(const char *host)
{
    for (size_t i = 0; host[i] != '\0'; i++) {
        if ((host[i] < '0' || host[i] > '9') && host[i] != '.') return false;
    }
    return true;
}

/* lwIP answers the first query after a Wi-Fi (re)association with a failure
 * now and then: the DNS server has just been learned from DHCP, or the first
 * UDP query is lost. A battery frame wakes, associates and fetches within the
 * same few seconds, so one failed lookup was turning into an error screen
 * that stayed up until the next wake. Three tries, a quarter second apart. */
#define NETGUARD_RESOLVE_ATTEMPTS 3
#define NETGUARD_RESOLVE_RETRY_MS 250

static void netguard_sleep_ms(unsigned ms)
{
#ifdef ESP_PLATFORM
    vTaskDelay(pdMS_TO_TICKS(ms));
#else
    /* nanosleep, not usleep: the strict-mode _POSIX_C_SOURCE above (the host
     * test build) leaves usleep undeclared on glibc. */
    struct timespec pause = { .tv_sec = ms / 1000u, .tv_nsec = (long)(ms % 1000u) * 1000000L };
    nanosleep(&pause, NULL);
#endif
}

#ifndef ESP_PLATFORM
static int (*s_test_getaddrinfo)(const char *, const char *, const struct addrinfo *,
                                 struct addrinfo **) = NULL;

void fos_netguard_set_test_getaddrinfo(int (*fn)(const char *node, const char *service,
                                                 const struct addrinfo *hints,
                                                 struct addrinfo **res))
{
    s_test_getaddrinfo = fn;
}
#endif

static int netguard_getaddrinfo(const char *host, struct addrinfo **result)
{
    struct addrinfo hints;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    int rc = -1;
    for (int attempt = 0; attempt < NETGUARD_RESOLVE_ATTEMPTS; attempt++) {
        if (attempt > 0) netguard_sleep_ms(NETGUARD_RESOLVE_RETRY_MS);
        *result = NULL;
#ifndef ESP_PLATFORM
        if (s_test_getaddrinfo != NULL) {
            rc = s_test_getaddrinfo(host, NULL, &hints, result);
        } else
#endif
        rc = getaddrinfo(host, NULL, &hints, result);
        if (rc == 0 && *result != NULL) return 0;
        if (*result != NULL) freeaddrinfo(*result);
        *result = NULL;
#ifndef ESP_PLATFORM
        /* A definite "no such name" is not going to change in 250 ms; only
         * the transient answers are worth a second query. lwIP reports
         * every failure as EAI_FAIL, so on the device all three run. */
        if (rc == EAI_NONAME) break;
#endif
    }
    return rc == 0 ? -1 : rc;
}

bool fos_netguard_url_allowed(const char *url, char *reason, size_t reason_len)
{
    return fos_netguard_check_url(url, reason, reason_len) == FOS_NETGUARD_ALLOWED;
}

uint32_t fos_netguard_host_hash(const char *host)
{
    uint32_t hash = 2166136261u;
    for (const unsigned char *c = (const unsigned char *)(host ? host : ""); *c; c++) {
        unsigned char ch = *c;
        if (ch >= 'A' && ch <= 'Z') ch = (unsigned char)(ch - 'A' + 'a');
        hash = (hash ^ ch) * 16777619u;
    }
    return hash;
}

fos_netguard_verdict_t fos_netguard_check_url(const char *url, char *reason, size_t reason_len)
{
    return fos_netguard_check_url_pinned(url, reason, reason_len, NULL);
}

/* The check behind both entry points. `scene_policy`: the scene policy's
 * check (off when the policy is off, exemptions honoured); otherwise every
 * URL is held to "public only", with no exemptions. */
static fos_netguard_verdict_t check_url(const char *url, char *reason, size_t reason_len,
                                        fos_netguard_pin_t *pin, bool scene_policy)
{
    if (reason != NULL && reason_len > 0) reason[0] = '\0';
    if (pin != NULL) memset(pin, 0, sizeof(*pin));

    if (scene_policy) {
        NETGUARD_LOCK();
        const bool blocking = s_block_local;
        NETGUARD_UNLOCK();
        if (!blocking) return FOS_NETGUARD_ALLOWED;
    }

    char host[FOS_NETGUARD_HOST_LEN];
    int port = 0;
    if (!fos_netguard_parse_url(url, host, sizeof(host), &port)) {
        if (reason != NULL && reason_len > 0) {
            snprintf(reason, reason_len, "not an http(s) URL with a usable host");
        }
        return FOS_NETGUARD_BLOCKED;
    }
    if (scene_policy && exempt_match(host, port)) return FOS_NETGUARD_ALLOWED;

    uint8_t v4[4];
    uint8_t v6[16];
    if (parse_ipv4(host, v4)) {
        if (!ipv4_is_private(v4)) return FOS_NETGUARD_ALLOWED;
        if (reason != NULL && reason_len > 0) {
            snprintf(reason, reason_len, "%s is a private address", host);
        }
        return FOS_NETGUARD_BLOCKED;
    }
    if (parse_ipv6(host, v6)) {
        if (!ipv6_is_private(v6)) return FOS_NETGUARD_ALLOWED;
        if (reason != NULL && reason_len > 0) {
            snprintf(reason, reason_len, "%s is a private address", host);
        }
        return FOS_NETGUARD_BLOCKED;
    }
    if (looks_numeric(host)) {
        if (reason != NULL && reason_len > 0) {
            snprintf(reason, reason_len, "%s is not a well-formed IP address", host);
        }
        return FOS_NETGUARD_BLOCKED;
    }

    /* A name. Reject if ANY answer is private: a DNS-rebinding record set that
     * mixes one public and one RFC1918 address must not pass, and the
     * connect() that follows takes whichever the stack prefers. */
    struct addrinfo *result = NULL;
    if (netguard_getaddrinfo(host, &result) != 0) {
        /* Unresolvable after the retries. The request cannot proceed (we have
         * nothing to classify), but this is a DNS failure, not a block, and
         * the caller words it that way. */
        if (reason != NULL && reason_len > 0) {
            snprintf(reason, reason_len, "could not resolve %s", host);
        }
        return FOS_NETGUARD_UNRESOLVED;
    }

    bool allowed = true;
    /* The private IPv4 answer, for the message: "homeassistant.local resolves
     * to private address 192.168.1.5" tells the owner which device it was. */
    uint8_t private_v4[4];
    bool have_private_v4 = false;
    /* The first IPv4 answer, which the connect is pinned to when every answer
     * is public. */
    uint8_t first_v4[4];
    bool have_first_v4 = false;
    for (const struct addrinfo *ai = result; ai != NULL && allowed; ai = ai->ai_next) {
        if (ai->ai_addr == NULL) continue;
        if (ai->ai_family == AF_INET) {
            const struct sockaddr_in *sin = (const struct sockaddr_in *)(const void *)ai->ai_addr;
            uint8_t bytes[4];
            memcpy(bytes, &sin->sin_addr, sizeof(bytes));
            if (!have_first_v4) {
                memcpy(first_v4, bytes, sizeof(first_v4));
                have_first_v4 = true;
            }
            if (ipv4_is_private(bytes)) {
                allowed = false;
                memcpy(private_v4, bytes, sizeof(private_v4));
                have_private_v4 = true;
            }
/* lwIP collapses AF_INET6 onto AF_UNSPEC and omits struct sockaddr_in6 when
 * built without IPv6, so testing for definedness is useless — it is always
 * defined. Without the branch an IPv6 answer falls into the else below and is
 * refused, which is the right way round. */
#if AF_INET6 != AF_UNSPEC
        } else if (ai->ai_family == AF_INET6) {
            const struct sockaddr_in6 *sin6 = (const struct sockaddr_in6 *)(const void *)ai->ai_addr;
            uint8_t bytes[16];
            memcpy(bytes, &sin6->sin6_addr, sizeof(bytes));
            if (ipv6_is_private(bytes)) allowed = false;
#endif
        } else {
            allowed = false; /* an address family we cannot classify */
        }
    }
    freeaddrinfo(result);

    if (!allowed) {
        if (reason != NULL && reason_len > 0 && have_private_v4) {
            snprintf(reason, reason_len, "%s resolves to private address %u.%u.%u.%u", host,
                     (unsigned)private_v4[0], (unsigned)private_v4[1],
                     (unsigned)private_v4[2], (unsigned)private_v4[3]);
        } else if (reason != NULL && reason_len > 0) {
            snprintf(reason, reason_len, "%s resolves to a private address", host);
        }
        return FOS_NETGUARD_BLOCKED;
    }
    if (pin != NULL) {
        if (!have_first_v4) {
            if (reason != NULL && reason_len > 0) {
                snprintf(reason, reason_len, "could not resolve %s to an IPv4 address", host);
            }
            return FOS_NETGUARD_UNRESOLVED;
        }
        pin->active = true;
        pin->host_hash = fos_netguard_host_hash(host);
        memcpy(pin->v4, first_v4, sizeof(pin->v4));
    }
    return FOS_NETGUARD_ALLOWED;
}

fos_netguard_verdict_t fos_netguard_check_url_pinned(const char *url, char *reason,
                                                     size_t reason_len, fos_netguard_pin_t *pin)
{
    return check_url(url, reason, reason_len, pin, true);
}

fos_netguard_verdict_t fos_netguard_check_public_url(const char *url, char *reason,
                                                     size_t reason_len, fos_netguard_pin_t *pin)
{
    return check_url(url, reason, reason_len, pin, false);
}

/* ------------------------------------------------------------- DNS pinning */

#ifdef ESP_PLATFORM
/* One pin per task with a scene request between its check and its connect:
 * the render task, and a JS fetch or an asset download alongside it. */
#define NETGUARD_PIN_SLOTS 4

typedef struct {
    TaskHandle_t task; /* NULL = free */
    uint32_t host_hash;
    uint8_t v4[4];
} netguard_task_pin_t;

static netguard_task_pin_t s_pins[NETGUARD_PIN_SLOTS];

bool fos_netguard_pin_for_task(const fos_netguard_pin_t *pin)
{
    if (pin == NULL || !pin->active) return true;
    TaskHandle_t self = xTaskGetCurrentTaskHandle();
    bool stored = false;
    NETGUARD_LOCK();
    netguard_task_pin_t *slot = NULL;
    for (size_t i = 0; i < NETGUARD_PIN_SLOTS; i++) {
        if (s_pins[i].task == self) {
            slot = &s_pins[i];
            break;
        }
        if (slot == NULL && s_pins[i].task == NULL) slot = &s_pins[i];
    }
    if (slot != NULL) {
        slot->task = self;
        slot->host_hash = pin->host_hash;
        memcpy(slot->v4, pin->v4, sizeof(slot->v4));
        stored = true;
    }
    NETGUARD_UNLOCK();
    return stored;
}

void fos_netguard_unpin_for_task(void)
{
    TaskHandle_t self = xTaskGetCurrentTaskHandle();
    NETGUARD_LOCK();
    for (size_t i = 0; i < NETGUARD_PIN_SLOTS; i++) {
        if (s_pins[i].task == self) memset(&s_pins[i], 0, sizeof(s_pins[i]));
    }
    NETGUARD_UNLOCK();
}

/* lwIP calls this from netconn_gethostbyname() on the resolving task, before
 * any DNS query: every getaddrinfo() on the device, so it stays a few
 * compares. A task holding a pin for this name gets the checked address;
 * everyone else (the cloud socket, OTA, the log push) resolves as usual. */
int lwip_hook_netconn_external_resolve(const char *name, ip_addr_t *addr, u8_t addrtype, err_t *err)
{
    (void)addrtype;
    if (name == NULL || addr == NULL || err == NULL) return 0;
    TaskHandle_t self = xTaskGetCurrentTaskHandle();
    const uint32_t hash = fos_netguard_host_hash(name);
    uint8_t v4[4];
    bool hit = false;
    NETGUARD_LOCK();
    for (size_t i = 0; i < NETGUARD_PIN_SLOTS; i++) {
        if (s_pins[i].task == self && s_pins[i].host_hash == hash) {
            memcpy(v4, s_pins[i].v4, sizeof(v4));
            hit = true;
            break;
        }
    }
    NETGUARD_UNLOCK();
    if (!hit) return 0;
    IP_ADDR4(addr, v4[0], v4[1], v4[2], v4[3]);
    *err = ERR_OK;
    return 1;
}
#endif
