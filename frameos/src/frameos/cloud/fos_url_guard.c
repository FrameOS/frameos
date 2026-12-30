/* See fos_url_guard.h. Host-testable: embedded/esp32/main/tests/test_fos_url_guard.c. */

/* glibc hides strncasecmp / strtok_r behind feature macros under -std=c11
 * (the host tests build with it); harmless under the IDF's gnu17. */
#if defined(__STRICT_ANSI__) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200112L
#endif

#include "fos_url_guard.h"

#include <ctype.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>

/* strlcpy without strlcpy: not declared under strict C11 on glibc. */
static void copy_bounded(char *dst, size_t dst_len, const char *src)
{
    if (dst_len == 0) return;
    size_t n = strlen(src);
    if (n >= dst_len) n = dst_len - 1;
    memcpy(dst, src, n);
    dst[n] = '\0';
}

/* Strict dotted-quad parser: exactly four 1-3 digit decimal groups, each
 * 0-255, single dots, nothing before or after. Deliberately stricter than the
 * `sscanf(host, "%u.%u.%u.%u%c", ...)` this replaces, which also accepted
 * leading whitespace, a `+`/`-` sign and leading zeros ("010.0.0.1"): Python's
 * `ipaddress.ip_address()` — the backend half of this rule, in
 * backend/app/utils/cloud_link.py::_is_local_host — rejects all three, so the
 * strict reading is the one that matches, and every rejection here fails
 * closed (the host is treated as public, so plain http:// is refused). */
static bool parse_ipv4_literal(const char *p, unsigned char value[4])
{
    for (int i = 0; i < 4; i++) {
        if (i > 0 && *p++ != '.') return false;
        if (*p < '0' || *p > '9') return false;
        if (*p == '0' && p[1] >= '0' && p[1] <= '9') return false;  /* no leading zeros */
        /* No leading zero and never over 255: three digits at most. */
        unsigned group = 0;
        while (*p >= '0' && *p <= '9') {
            group = group * 10 + (unsigned)(*p++ - '0');
            if (group > 255) return false;
        }
        value[i] = (unsigned char)group;
    }
    return *p == '\0';
}

/* What a host is written in: letters, digits, `.`, `-` and `_` for a name
 * or a dotted quad; hex digits, `:` and `.` for an IPv6 literal. A bit a
 * character from 0x20 to 0x7F, never the C library's classes, which a
 * locale moves (and a third of the code that comparing ranges was). The
 * host test asks every byte of both rows. */
static bool host_char(unsigned char c, bool literal)
{
    static const unsigned char k_written_in[2][12] = {
        { 0x00, 0x60, 0xFF, 0x03, 0xFE, 0xFF, 0xFF, 0x87, 0xFE, 0xFF, 0xFF, 0x07 }, /* a name */
        { 0x00, 0x40, 0xFF, 0x07, 0x7E, 0x00, 0x00, 0x00, 0x7E, 0x00, 0x00, 0x00 }, /* a literal */
    };
    const unsigned at = (unsigned)c - 0x20;
    return at < 96 && ((k_written_in[literal ? 1 : 0][at >> 3] >> (at & 7)) & 1) != 0;
}

bool fos_url_host_is_local(const char *host)
{
    if (!host || !host[0]) return false;

    /* Case-insensitive suffix/exact name checks. */
    const size_t len = strlen(host);
    if (len < 128) { /* longer than this is never a local name */
        if (strcasecmp(host, "localhost") == 0) return true;
        if (len > 6 && strcasecmp(host + len - 6, ".local") == 0) return true;
        if (len > 10 && strcasecmp(host + len - 10, ".localhost") == 0) return true;
    }

    /* IPv6 literals arrive without brackets here: hex digits and colons,
     * nothing else (a name is never one, whatever letters it begins with). */
    if (strchr(host, ':')) {
        for (const char *p = host; *p; p++) {
            if (*p == '.' || !host_char((unsigned char)*p, true)) return false;
        }
        if (strcmp(host, "::1") == 0) return true;                    /* loopback */
        if ((host[0] | 0x20) != 'f') return false;
        const char second = (char)(host[1] | 0x20);
        return second == 'c' || second == 'd' ||                      /* ULA fc00::/7 */
               strncasecmp(host + 1, "e80:", 4) == 0;                 /* link-local fe80: */
    }

    /* The address's first two groups against each local network's, under
     * its mask. */
    static const unsigned short k_local_nets[][2] = {
        { 0x7F00, 0xFF00 }, /* 127/8        loopback */
        { 0x0A00, 0xFF00 }, /* 10/8         RFC1918 */
        { 0xAC10, 0xFFF0 }, /* 172.16/12    RFC1918 */
        { 0xC0A8, 0xFFFF }, /* 192.168/16   RFC1918 */
        { 0xA9FE, 0xFFFF }, /* 169.254/16   link-local */
        { 0x6440, 0xFFC0 }, /* 100.64/10    CGNAT */
    };
    unsigned char v[4];
    if (!parse_ipv4_literal(host, v)) return false;
    const unsigned first_two = (unsigned)v[0] << 8 | v[1];
    for (size_t i = 0; i < sizeof(k_local_nets) / sizeof(k_local_nets[0]); i++) {
        if ((first_two & k_local_nets[i][1]) == k_local_nets[i][0]) return true;
    }
    return false;
}

bool fos_url_split_scheme(const char *url, const char *secure_scheme,
                          const char *plain_scheme, bool *is_secure,
                          char *host, size_t host_len)
{
    const char *rest;
    if (strncasecmp(url, secure_scheme, strlen(secure_scheme)) == 0) {
        *is_secure = true;
        rest = url + strlen(secure_scheme);
    } else if (strncasecmp(url, plain_scheme, strlen(plain_scheme)) == 0) {
        *is_secure = false;
        rest = url + strlen(plain_scheme);
    } else {
        return false;
    }
    copy_bounded(host, host_len, rest);
    size_t cut = strcspn(host, "/?#");
    host[cut] = '\0';
    /* Anything with userinfo, or otherwise not a bare host[:port], is left
     * intact here and fails the host check below rather than being guessed. */
    return host[0] != '\0';
}

/* Where the bare host of "host[:port]" stands: its start and its length, and
 * what follows it, the end or the colon of a port. NULL for what is no
 * host[:port] of a URL, because two clients read such a thing two ways and
 * the host checked has to be the host dialed. Never guessed at.
 *
 * One pass: what a host is written in, a literal's closing bracket, then
 * the end or a colon and digits. So nothing else gets through: userinfo
 * ("[::1]:80@name" is a name on the open internet to every client that
 * reads it at all), "[::1].name", a stray bracket, a backslash, a space,
 * and without brackets a second colon ("fd.example.com::" is a name with a
 * port to more than one client, and read as a literal it began with the
 * letters of a private address). */
static const char *host_span(const char *hostport, const char **start, size_t *len)
{
    const bool literal = hostport[0] == '[';
    const char *p = hostport + (literal ? 1 : 0);
    *start = p;
    while (host_char((unsigned char)*p, literal)) p++;
    *len = (size_t)(p - *start);
    if (*len == 0) return NULL;
    if (literal && *p++ != ']') return NULL;
    const char *tail = p;
    if (*p == ':') {
        do {
            p++;
        } while (*p >= '0' && *p <= '9');
    }
    return *p == '\0' ? tail : NULL;
}

void fos_url_host_only(const char *hostport, char *out, size_t out_len)
{
    const char *host;
    size_t n;
    if (out_len == 0) return;
    out[0] = '\0';
    if (host_span(hostport, &host, &n) == NULL) return;
    if (n >= out_len) n = out_len - 1;
    memcpy(out, host, n);
    out[n] = '\0';
}

bool fos_url_host_port(const char *url, bool ws, char *host, size_t host_len, int *port)
{
    bool is_secure = false;
    char hostport[FOS_URL_GUARD_LEN];
    const char *start;
    size_t n;

    if (url == NULL || url[0] == '\0') return false;
    if (!fos_url_split_scheme(url, ws ? "wss://" : "https://", ws ? "ws://" : "http://",
                              &is_secure, hostport, sizeof(hostport))) {
        return false;
    }
    const char *tail = host_span(hostport, &start, &n);
    if (tail == NULL || n >= host_len) return false; /* never half a host */
    memcpy(host, start, n);
    host[n] = '\0';

    int value = is_secure ? 443 : 80;
    if (*tail == ':') {
        /* Digits to the end, host_span saw to that. */
        value = 0;
        for (const char *p = tail + 1; *p; p++) {
            value = value * 10 + (*p - '0');
            if (value > 65535) return false;
        }
    }
    if (value == 0) return false;
    *port = value;
    return true;
}

bool fos_url_transport_ok(const char *url, bool ws, const char **reason)
{
    const char *why = NULL;
    bool is_secure = false;
    char hostport[FOS_URL_GUARD_LEN];
    char host[FOS_URL_GUARD_LEN];
    bool ok = false;

    if (!url || !url[0]) {
        why = "empty";
    } else if (!fos_url_split_scheme(url, ws ? "wss://" : "https://",
                                     ws ? "ws://" : "http://", &is_secure,
                                     hostport, sizeof(hostport))) {
        why = ws ? "must be a ws:// or wss:// URL"
                 : "must be an http:// or https:// URL";
    } else if (is_secure) {
        ok = true;
    } else {
        fos_url_host_only(hostport, host, sizeof(host));
        if (fos_url_host_is_local(host)) {
            ok = true;
        } else {
            why = ws ? "ws:// is allowed only for localhost, .local and "
                       "private-network hosts (development)"
                     : "http:// is allowed only for localhost, .local and "
                       "private-network hosts (development)";
        }
    }
    if (reason) *reason = why;
    return ok;
}

/* Does the URL name this machine itself, by any of the three names? */
static bool names_loopback(const char *url)
{
    return strstr(url, "://localhost") != NULL || strstr(url, "://127.0.0.1") != NULL ||
           strstr(url, "://[::1]") != NULL;
}

bool fos_ws_url_matches_provider(const char *ws_url, const char *cloud_url)
{
    if (ws_url == NULL || !names_loopback(ws_url)) return true;
    return cloud_url != NULL && names_loopback(cloud_url);
}

bool fos_url_origin(const char *url, char *out, size_t out_len)
{
    const char *scheme;
    const char *rest;
    if (!url) return false;
    if (strncasecmp(url, "https://", 8) == 0) { scheme = "https://"; rest = url + 8; }
    else if (strncasecmp(url, "http://", 7) == 0) { scheme = "http://"; rest = url + 7; }
    else if (strncasecmp(url, "wss://", 6) == 0) { scheme = "https://"; rest = url + 6; }
    else if (strncasecmp(url, "ws://", 5) == 0) { scheme = "http://"; rest = url + 5; }
    else return false;
    size_t host_len = strcspn(rest, "/?#");
    if (host_len == 0 || memchr(rest, '@', host_len)) return false;
    int n = snprintf(out, out_len, "%s%.*s", scheme, (int)host_len, rest);
    if (n <= 0 || (size_t)n >= out_len) return false;
    for (char *p = out; *p; p++) *p = (char)tolower((unsigned char)*p);
    return true;
}

bool fos_url_download_is_first_party(const char *download_url, const char *base_url,
                                     const char *ws_url)
{
    char have[FOS_URL_GUARD_LEN];
    char want[FOS_URL_GUARD_LEN];
    if (!fos_url_origin(download_url, have, sizeof(have))) return false;
    if (base_url && fos_url_origin(base_url, want, sizeof(want)) && strcmp(want, have) == 0) {
        return true;
    }
    if (ws_url && ws_url[0] && fos_url_origin(ws_url, want, sizeof(want)) &&
        strcmp(want, have) == 0) {
        return true;
    }
    return false;
}

bool fos_url_origin_is_host(const char *origin, const char *host)
{
    if (origin == NULL || host == NULL || host[0] == '\0') return false;
    const char *rest = NULL;
    if (strncasecmp(origin, "http://", 7) == 0) rest = origin + 7;
    else if (strncasecmp(origin, "https://", 8) == 0) rest = origin + 8;
    return rest != NULL && strcasecmp(rest, host) == 0;
}
