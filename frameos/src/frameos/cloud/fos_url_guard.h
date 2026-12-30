/*
 * Provider URL rules, kept as plain C over strings so they can be argued
 * about on a laptop (embedded/esp32/main/tests/test_fos_url_guard.c): which
 * hosts count as "local" for the plain-transport exception, the http/https
 * and ws/wss transport rule, the stale ws_url override guard, and the origin
 * comparison that keeps the bearer token on the control plane's own host.
 *
 * One file for every host: the ESP32's shell (fos_cloud.c, fos_ota.c,
 * fos_http.c) and the Linux runtime's cloud client (cloud/link_state.nim,
 * which compiles it). No IDF, no logging, no globals: the callers own the
 * policy decisions, the words a person reads and the log lines.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>

/* Working-buffer size for host[:port] / origin strings; mirrors FOS_URL_LEN
 * in fos_config.h (asserted equal there). */
#define FOS_URL_GUARD_LEN 256

/* Hosts where a plain (unencrypted) transport is acceptable, because no
 * meaningful third party can sit on the path: localhost, `.local` /
 * `.localhost` names, loopback, RFC1918, link-local and CGNAT literals
 * (dotted quads parsed strictly: no leading zeros, no sign, no whitespace —
 * Python's ipaddress rejects those too, and the backend half of this rule
 * is backend/app/utils/cloud_link.py::_is_local_host). IPv6 literals
 * arrive WITHOUT brackets and are hex digits and colons alone. Same rule as
 * docs/cloud-link.md. */
bool fos_url_host_is_local(const char *host);

/* Split "scheme://host[:port][/path]" into a secure flag + host[:port].
 * False when the URL has neither the secure nor the plain scheme, or no
 * host. Userinfo ("a@b") is left in the host part and fails the host
 * checks downstream rather than being guessed. */
bool fos_url_split_scheme(const char *url, const char *secure_scheme,
                          const char *plain_scheme, bool *is_secure,
                          char *host, size_t host_len);

/* Strip [] and a single :port so the result is a bare name or literal.
 * Empty for what is no host[:port] of a URL, because two clients read such
 * a thing two ways and the host checked has to be the host dialed. A host
 * is what a host is written in (letters, digits, `.`, `-`, `_`; in brackets
 * hex digits, `:` and `.`), then the end or a colon and digits: so nothing
 * with userinfo's `@`, with brackets that do not close or are followed by
 * anything but a :port, with a second colon outside brackets, with a stray
 * bracket, a backslash or a space. */
void fos_url_host_only(const char *hostport, char *out, size_t out_len);

/* The host and the port a URL of the provider is reached at: the bare name
 * or literal (as fos_url_host_only gives it) and the port written, else the
 * scheme's (443 secure, 80 plain). `ws` reads ws:// and wss://, else http://
 * and https://. False for any other shape, userinfo and a port that is no
 * number from 1 to 65535 among them: the one endpoint a managed frame's
 * scenes may still reach on a private network is never a guess. */
bool fos_url_host_port(const char *url, bool ws, char *host, size_t host_len, int *port);

/* The transport rule for both wire shapes: the secure scheme (https / wss)
 * is fine anywhere; the plain one (http / ws) only for hosts
 * fos_url_host_is_local() accepts. `reason` (optional) receives a static
 * string on refusal. */
bool fos_url_transport_ok(const char *url, bool ws, const char **reason);

/* Is this ws_url override plausible for the provider we are enrolled with?
 * A loopback override is only credible when cloud_url is loopback too;
 * anything else is a leftover from a previous life. Empty ws_url: true. */
bool fos_ws_url_matches_provider(const char *ws_url, const char *cloud_url);

/* "scheme://host[:port]" of an http(s)/ws(s) URL, lowercased, with ws
 * mapped onto http so a wss:// ws_url compares equal to the https:// origin
 * it serves. False for any other shape, including userinfo. */
bool fos_url_origin(const char *url, char *out, size_t out_len);

/* Does download_url share an origin with the control plane (base_url) or
 * with the cloud's enrollment ws_url (NULL / "" when there is none)? The
 * frame's bearer goes only to a first-party origin. */
bool fos_url_download_is_first_party(const char *download_url, const char *base_url,
                                     const char *ws_url);

/* Is `origin` (a request's Origin header, "scheme://host[:port]") the page
 * that request's own Host header names? The device's HTTP server asks it of
 * every request that changes something (fos_http.c): a browser names the page
 * a request came from, and the device's own pages are the ones served under
 * the Host the request was sent to. Text against text, case aside: a browser
 * writes both from one URL and leaves a default port out of both. False for
 * "null", for any other scheme, and for an empty host. */
bool fos_url_origin_is_host(const char *origin, const char *host);
