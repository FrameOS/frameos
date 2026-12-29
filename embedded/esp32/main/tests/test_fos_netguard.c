/*
 * Host tests for the private-network egress guard. No IDF, no CMake, no mocks:
 * fos_netguard.c keeps its classifier and URL parser as plain C over strings
 * precisely so the interesting half can be argued about on a laptop.
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Icomponents/frameos_nim/include \
 *      components/frameos_nim/fos_netguard.c main/tests/test_fos_netguard.c \
 *      -o /tmp/test_fos_netguard && /tmp/test_fos_netguard
 *
 * (backend/app/tasks/tests/test_esp32_netguard.py does exactly that in CI.)
 *
 * The bias under test is one-directional, like the SD probe next door but for
 * the opposite reason: a wrong "public" lets a cloud-installed scene reach the
 * owner's router, a wrong "private" costs a scene one unreachable host. So
 * every input this cannot parse must come back private, and most of the cases
 * below assert exactly that.
 */
/* getaddrinfo() and friends under -std=c11, as in fos_netguard.c. */
#if defined(__STRICT_ANSI__) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200112L
#endif

#include <netdb.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>

#include "fos_netguard.h"

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond, ...)                                                       \
    do {                                                                       \
        g_checks++;                                                            \
        if (!(cond)) {                                                         \
            g_failures++;                                                      \
            printf("FAIL %s:%d: ", __func__, __LINE__);                        \
            printf(__VA_ARGS__);                                               \
            printf("\n");                                                      \
        }                                                                      \
    } while (0)

static void expect_private(const char *ip)
{
    g_checks++;
    if (!fos_netguard_is_private_ip(ip)) {
        g_failures++;
        printf("FAIL %-42s classified PUBLIC, want private\n", ip);
    }
}

static void expect_public(const char *ip)
{
    g_checks++;
    if (fos_netguard_is_private_ip(ip)) {
        g_failures++;
        printf("FAIL %-42s classified PRIVATE, want public\n", ip);
    }
}

/* --------------------------------------------------------------------- */
/* IPv4 classification                                                     */

static void test_ipv4_private_ranges(void)
{
    expect_private("0.0.0.0");
    expect_private("0.1.2.3");          /* 0/8 */
    expect_private("10.0.0.1");
    expect_private("10.255.255.255");
    expect_private("100.64.0.1");       /* CGNAT low edge */
    expect_private("100.127.255.254");  /* CGNAT high edge */
    expect_private("127.0.0.1");
    expect_private("127.255.255.255");
    expect_private("169.254.1.1");      /* link-local */
    expect_private("172.16.0.1");
    expect_private("172.31.255.254");
    expect_private("192.0.0.1");        /* IETF protocol assignments */
    expect_private("192.168.1.1");
    expect_private("198.18.0.1");       /* benchmarking */
    expect_private("198.19.255.254");
    expect_private("224.0.0.1");        /* multicast */
    expect_private("239.255.255.250");  /* SSDP — the classic LAN pivot */
    expect_private("240.0.0.1");
    expect_private("255.255.255.255");
}

static void test_ipv4_public_and_edges(void)
{
    expect_public("8.8.8.8");
    expect_public("1.1.1.1");
    expect_public("93.184.216.34");
    /* One step outside each private block: these must stay reachable. */
    expect_public("9.255.255.255");
    expect_public("11.0.0.1");
    expect_public("100.63.255.255");    /* just below CGNAT */
    expect_public("100.128.0.1");       /* just above CGNAT */
    expect_public("126.255.255.255");
    expect_public("128.0.0.1");
    expect_public("169.253.255.255");
    expect_public("169.255.0.1");
    expect_public("172.15.255.255");
    expect_public("172.32.0.1");
    expect_public("192.0.1.1");         /* 192.0.0.0/24 is /24, not /16 */
    expect_public("192.167.255.255");
    expect_public("192.169.0.1");
    expect_public("198.17.255.255");
    expect_public("198.20.0.1");
    expect_public("223.255.255.255");   /* just below multicast */
    expect_public("8.8.4.4");
}

static void test_unparseable_is_private(void)
{
    /* Fail closed. Every one of these is about to be handed to connect(). */
    expect_private("");
    expect_private("example.com");
    expect_private("1.2.3");            /* lwIP's aton would read this as 1.2.0.3 */
    expect_private("1.2.3.4.5");
    expect_private("256.1.1.1");
    expect_private("1.2.3.4 ");
    expect_private(" 1.2.3.4");
    expect_private("1.2.3.-4");
    expect_private("1.2.3.4/8");
    expect_private("1..2.3");
    expect_private("....");
    /* Leading zeros and 0x are ambiguous: decimal here, octal/hex in lwIP's
     * ip4addr_aton. 0177.0.0.1 would be 177.0.0.1 (public) read one way and
     * 127.0.0.1 (loopback) read the other, so it must not parse. */
    expect_private("0177.0.0.1");
    expect_private("010.0.0.1");
    expect_private("192.168.01.1");
    expect_private("0x7f.0.0.1");
    expect_private("2130706433");
    /* Nothing crashes on a NULL. */
    expect_private(NULL);
}

/* --------------------------------------------------------------------- */
/* IPv6 classification                                                     */

static void test_ipv6_private(void)
{
    expect_private("::");
    expect_private("::1");
    expect_private("0:0:0:0:0:0:0:1");
    expect_private("fc00::1");          /* ULA */
    expect_private("fd12:3456::1");
    expect_private("fe80::1");          /* link-local */
    expect_private("febf:ffff::1");     /* fe80::/10 top edge */
    expect_private("ff02::1");          /* multicast */
    expect_private("ff00::");
    /* IPv4-mapped and the deprecated IPv4-compatible form both carry an IPv4
     * address in the low 32 bits. ::127.0.0.1 once passed as "public". */
    expect_private("::ffff:127.0.0.1");
    expect_private("::ffff:192.168.1.1");
    expect_private("::127.0.0.1");
    expect_private("::192.168.1.1");
    expect_private("::10.0.0.1");
    /* NAT64: another wrapper around an IPv4 destination. */
    expect_private("64:ff9b::192.168.1.1");
    expect_private("64:ff9b::10.0.0.1");
    expect_private("64:ff9b:1::8.8.8.8");       /* a network's own NAT64 */
    expect_private("2002:c0a8:0101::1");        /* 6to4 around 192.168.1.1 */
    expect_private("fec0::1");                  /* the old site-local */
}

static void test_ipv6_public(void)
{
    expect_public("2001:4860:4860::8888");
    expect_public("2606:4700:4700::1111");
    expect_public("2001:db8::1");       /* documentation range, but not private */
    expect_public("::ffff:8.8.8.8");
    expect_public("::8.8.8.8");
    expect_public("64:ff9b::8.8.8.8");
    expect_public("2002:0808:0808::1");         /* 6to4 around 8.8.8.8 */
    expect_public("fbff::1");           /* one below fc00::/7 */
    expect_public("fe00::1");           /* below fe80::/10 */
}

static void test_ipv6_malformed_is_private(void)
{
    expect_private(":");
    expect_private(":::");
    expect_private(":1");
    expect_private("1:");
    expect_private("1:2:3:4:5:6:7");            /* too few groups, no "::" */
    expect_private("1:2:3:4:5:6:7:8:9");        /* too many */
    expect_private("1::2::3");                  /* two "::" runs */
    expect_private("1:2:3:4:5:6:7:8::");        /* "::" standing for nothing */
    expect_private("12345::1");                 /* five hex digits */
    expect_private("gggg::1");
    expect_private("fe80::1%eth0");             /* zone id: not parsed => private */
    expect_private("[::1]");                    /* brackets belong to the URL */
    expect_private("::ffff:999.1.1.1");
    expect_private("::ffff:1.2.3");
}

/* --------------------------------------------------------------------- */
/* URL parsing                                                             */

static void expect_url(const char *url, const char *want_host, int want_port)
{
    char host[FOS_NETGUARD_HOST_LEN];
    int port = -1;
    g_checks++;
    const bool ok = fos_netguard_parse_url(url, host, sizeof(host), &port);
    if (!ok || strcmp(host, want_host) != 0 || port != want_port) {
        g_failures++;
        printf("FAIL parse %-52s got ok=%d host=%s port=%d, want %s:%d\n",
               url, (int)ok, host, port, want_host, want_port);
    }
}

static void expect_url_rejected(const char *url)
{
    char host[FOS_NETGUARD_HOST_LEN];
    int port = -1;
    g_checks++;
    if (fos_netguard_parse_url(url, host, sizeof(host), &port)) {
        g_failures++;
        printf("FAIL parse %-52s accepted as %s:%d, want rejected\n", url, host, port);
    }
}

static void test_url_parser(void)
{
    expect_url("http://example.com/", "example.com", 80);
    expect_url("https://example.com/", "example.com", 443);
    expect_url("HTTP://Example.COM/x", "Example.COM", 80);
    expect_url("https://example.com:8443/a/b?c=d#e", "example.com", 8443);
    expect_url("http://192.168.1.1", "192.168.1.1", 80);
    expect_url("http://example.com:/path", "example.com", 80); /* empty port */
    expect_url("http://[::1]/", "::1", 80);
    expect_url("http://[fe80::1]:8080/x", "fe80::1", 8080);
    expect_url("http://example.com?q=1", "example.com", 80);
    expect_url("http://example.com#frag", "example.com", 80);
    expect_url("http://host:65535/", "host", 65535);

    /* Userinfo. http://example.com@192.168.1.1/ is a request to the LAN
     * address; a parser that stops at the first '@'-free token gets this
     * backwards and hands an SSRF straight through. */
    expect_url("http://example.com@192.168.1.1/", "192.168.1.1", 80);
    expect_url("http://user:pass@10.0.0.5:8080/x", "10.0.0.5", 8080);
    expect_url("http://a@b@127.0.0.1/", "127.0.0.1", 80);

    expect_url_rejected(NULL);
    expect_url_rejected("");
    expect_url_rejected("example.com");           /* no scheme */
    expect_url_rejected("ftp://example.com/");
    expect_url_rejected("file:///etc/passwd");
    expect_url_rejected("http://");
    expect_url_rejected("http:///path");          /* empty host */
    expect_url_rejected("http://@/x");
    expect_url_rejected("http://host:99999/");    /* port out of range */
    expect_url_rejected("http://host:0/");
    expect_url_rejected("http://host:80x/");
    expect_url_rejected("http://::1/");           /* unbracketed IPv6 */
    expect_url_rejected("http://[::1/");          /* unterminated bracket */
    expect_url_rejected("http://[::1]x/");
}

/* --------------------------------------------------------------------- */
/* What a log line may show of a URL                                       */

static void expect_origin(const char *url, const char *want)
{
    char out[FOS_NETGUARD_LOG_URL_LEN];
    g_checks++;
    fos_netguard_url_origin(url, out, sizeof(out));
    if (strcmp(out, want) != 0) {
        g_failures++;
        printf("FAIL origin %-52s got \"%s\", want \"%s\"\n", url ? url : "(null)", out, want);
    }
}

static void test_url_origin(void)
{
    /* A Photos share link: the token is in the path, the photo in the query. */
    expect_origin("https://cloud.frameos.net/api/photos/shared/pk_abc/file?path=beach%2Fa.jpg",
                  "https://cloud.frameos.net");
    expect_origin("HTTP://Example.COM:8080/x?key=secret#frag", "http://example.com:8080");
    expect_origin("http://user:pa@ss@192.168.1.1:8123/api", "http://192.168.1.1:8123");
    expect_origin("rtsp://admin:hunter2@cam.local/stream", "rtsp://cam.local");
    expect_origin("http://[fe80::1]:8080/x", "http://[fe80::1]:8080");
    expect_origin("https://[2001:db8::1]/", "https://[2001:db8::1]");
    expect_origin("https://example.com?token=1", "https://example.com");
    expect_origin("http://example.com:/x", "http://example.com");

    expect_origin(NULL, FOS_NETGUARD_INVALID_URL);
    expect_origin("", FOS_NETGUARD_INVALID_URL);
    expect_origin("example.com/path?key=1", FOS_NETGUARD_INVALID_URL); /* no scheme */
    expect_origin("pk_abc", FOS_NETGUARD_INVALID_URL);
    expect_origin("://host/x", FOS_NETGUARD_INVALID_URL);
    expect_origin("https:///pk_abc", FOS_NETGUARD_INVALID_URL);  /* empty host */
    expect_origin("https://user:secret@/x", FOS_NETGUARD_INVALID_URL);
    expect_origin("https://host:80x/", FOS_NETGUARD_INVALID_URL);
    expect_origin("https://[::1/", FOS_NETGUARD_INVALID_URL);
    expect_origin("https://[::1]x/", FOS_NETGUARD_INVALID_URL);
    expect_origin("https://sec ret/", FOS_NETGUARD_INVALID_URL);
    expect_origin("data:image/png;base64,iVBOR?u=http://x/", FOS_NETGUARD_INVALID_URL);

    /* A small buffer truncates the origin; nothing past the host appears. */
    char small[12];
    fos_netguard_url_origin("https://example.com/pk_abc", small, sizeof(small));
    CHECK(strcmp(small, "https://exa") == 0, "truncated origin, got \"%s\"", small);
}

/* --------------------------------------------------------------------- */
/* The policy as a whole                                                   */

static void expect_allowed(const char *url)
{
    char reason[128] = "";
    g_checks++;
    if (!fos_netguard_url_allowed(url, reason, sizeof(reason))) {
        g_failures++;
        printf("FAIL allow  %-52s blocked: %s\n", url, reason);
    }
}

static void expect_blocked(const char *url, const char *want_reason_fragment)
{
    char reason[128] = "";
    g_checks++;
    if (fos_netguard_url_allowed(url, reason, sizeof(reason))) {
        g_failures++;
        printf("FAIL block  %-52s allowed\n", url);
    } else if (strstr(reason, want_reason_fragment) == NULL) {
        g_failures++;
        printf("FAIL block  %-52s reason=\"%s\", want it to mention \"%s\"\n",
               url, reason, want_reason_fragment);
    }
}

static void test_policy_off_allows_everything(void)
{
    fos_netguard_set_policy(false);
    fos_netguard_clear_exempt();
    CHECK(!fos_netguard_policy_active(), "policy should be off");
    expect_allowed("http://192.168.1.1/admin");
    expect_allowed("http://127.0.0.1:8989/api");
    expect_allowed("ftp://192.168.1.1/");   /* not our business when off */
    expect_allowed("nonsense");
}

static void test_policy_on_blocks_literals(void)
{
    fos_netguard_set_policy(true);
    fos_netguard_clear_exempt();
    CHECK(fos_netguard_policy_active(), "policy should be on");

    expect_blocked("http://192.168.1.1/admin", "private");
    expect_blocked("http://10.0.0.1:8080/", "private");
    expect_blocked("http://127.0.0.1:8989/api", "private");
    expect_blocked("http://[::1]:3000/", "private");
    expect_blocked("http://[fd00::1]/", "private");
    expect_blocked("http://[::ffff:192.168.0.1]/", "private");
    expect_blocked("http://169.254.169.254/latest/meta-data/", "private");
    /* The userinfo trick again, this time end to end. */
    expect_blocked("http://example.com@192.168.1.1/", "private");
    /* Ambiguous numerics never reach the resolver. */
    expect_blocked("http://0177.0.0.1/", "well-formed");
    expect_blocked("http://127.1/", "well-formed");
    /* Not an http(s) URL at all. */
    expect_blocked("ftp://192.168.1.1/", "http(s)");
    expect_blocked("gopher://8.8.8.8/", "http(s)");

    expect_allowed("http://8.8.8.8/");
    expect_allowed("https://93.184.216.34/x");
    expect_allowed("http://[2001:4860:4860::8888]/");
}

static void test_exemptions(void)
{
    fos_netguard_set_policy(true);
    fos_netguard_clear_exempt();

    /* The provider's own endpoint — a dev provider on the LAN is exactly the
     * case this exists for. */
    CHECK(fos_netguard_set_exempt("10.4.0.47", 8989), "exempt should be stored");
    expect_allowed("http://10.4.0.47:8989/api/frames/enroll");
    expect_blocked("http://10.4.0.47:8990/api", "private");   /* other port */
    expect_blocked("http://10.4.0.48:8989/api", "private");   /* other host */

    /* Case-insensitive on the host, like the native build's lowercase list. */
    fos_netguard_clear_exempt();
    CHECK(fos_netguard_set_exempt("Dev.Example.COM", 8787), "exempt should be stored");
    expect_allowed("http://dev.example.com:8787/api");
    expect_allowed("http://DEV.EXAMPLE.com:8787/api");

    /* port <= 0 exempts every port on the host. */
    fos_netguard_clear_exempt();
    CHECK(fos_netguard_set_exempt("192.168.7.7", 0), "exempt should be stored");
    expect_allowed("http://192.168.7.7/");
    expect_allowed("http://192.168.7.7:9000/");

    /* The list is bounded and rejects what does not fit; a refused entry must
     * never silently widen the policy. */
    fos_netguard_clear_exempt();
    for (int i = 0; i < FOS_NETGUARD_EXEMPT_MAX; i++) {
        char host[32];
        snprintf(host, sizeof(host), "10.0.0.%d", i + 1);
        CHECK(fos_netguard_set_exempt(host, 80), "entry %d should fit", i);
    }
    CHECK(!fos_netguard_set_exempt("10.0.0.99", 80), "the list should be full");
    expect_blocked("http://10.0.0.99/", "private");
    CHECK(!fos_netguard_set_exempt(NULL, 80), "NULL host must be refused");
    CHECK(!fos_netguard_set_exempt("", 80), "empty host must be refused");

    fos_netguard_clear_exempt();
    expect_blocked("http://10.0.0.1/", "private");
}

static void test_name_resolution(void)
{
    /* The one name every host resolves, and it resolves to loopback: enough to
     * prove the getaddrinfo path classifies what it gets back rather than
     * waving names through. Nothing else here touches DNS — a test suite that
     * needs the internet is a test suite that fails on a train. */
    fos_netguard_set_policy(true);
    fos_netguard_clear_exempt();
    expect_blocked("http://localhost:8989/api", "resolve");

    /* ...and an exemption still wins over resolution, which is what keeps a
     * dev provider on `http://localhost:8989` reachable. */
    CHECK(fos_netguard_set_exempt("localhost", 8989), "exempt should be stored");
    expect_allowed("http://localhost:8989/api");
    expect_blocked("http://localhost:9999/api", "resolve");
}

static void test_unresolvable_is_not_a_block(void)
{
    /* .invalid never resolves (RFC 6761), on a train or off it. A name the
     * resolver cannot answer is refused - the connect would resolve it again,
     * which is the rebinding hole - but it is a DNS failure the scene must hear
     * as one. 2026-10-10: a cloud frame woke, asked for gallery.frameos.net
     * before its DNS was ready, and the panel said the gallery was "blocked on
     * cloud-managed frames".
     * The name is fully qualified (the trailing dot): the resolver then never
     * tries the host's search domains, one of which answered every name with a
     * wildcard record on a developer's machine (gallery.invalid.<domain>). */
    fos_netguard_set_policy(true);
    fos_netguard_clear_exempt();
    char reason[96] = "";
    fos_netguard_verdict_t verdict =
        fos_netguard_check_url("http://gallery.invalid./image.png", reason, sizeof(reason));
    CHECK(verdict == FOS_NETGUARD_UNRESOLVED, "verdict %d, want UNRESOLVED", (int)verdict);
    CHECK(strstr(reason, "could not resolve gallery.invalid") != NULL, "reason %s", reason);
    CHECK(strstr(reason, "block") == NULL, "a DNS failure must not read as a block: %s", reason);
    CHECK(!fos_netguard_url_allowed("http://gallery.invalid./image.png", reason, sizeof(reason)),
          "the bool view still refuses what it cannot classify");

    /* The policy answers stay distinct from it. */
    verdict = fos_netguard_check_url("http://10.0.0.1/", reason, sizeof(reason));
    CHECK(verdict == FOS_NETGUARD_BLOCKED, "literal: verdict %d, want BLOCKED", (int)verdict);
    verdict = fos_netguard_check_url("http://localhost:9999/", reason, sizeof(reason));
    CHECK(verdict == FOS_NETGUARD_BLOCKED, "loopback name: verdict %d, want BLOCKED", (int)verdict);
    fos_netguard_set_policy(false);
    verdict = fos_netguard_check_url("http://gallery.invalid/image.png", reason, sizeof(reason));
    CHECK(verdict == FOS_NETGUARD_ALLOWED, "policy off never resolves: verdict %d", (int)verdict);
}

/* Names for test_pin, answered with numeric getaddrinfo() results so the
 * library's own freeaddrinfo() frees them. */
static int fake_getaddrinfo(const char *node, const char *service, const struct addrinfo *hints,
                            struct addrinfo **res)
{
    const char *answer = NULL;
    if (strcasecmp(node, "gallery.example") == 0) answer = "93.184.216.34";
    else if (strcasecmp(node, "rebind.example") == 0) answer = "192.168.1.1";
    else if (strcasecmp(node, "v6only.example") == 0) answer = "2606:2800:220:1::248";
    if (answer == NULL) return EAI_NONAME;
    struct addrinfo numeric = *hints;
    numeric.ai_flags |= AI_NUMERICHOST;
    return getaddrinfo(answer, service, &numeric, res);
}

static void test_pin(void)
{
    /* DNS rebinding: the connect must go to the address the check saw, not a
     * second answer. The check hands that address out for a name it resolved,
     * and only then. */
    fos_netguard_set_test_getaddrinfo(fake_getaddrinfo);
    fos_netguard_set_policy(true);
    fos_netguard_clear_exempt();
    char reason[96] = "";
    fos_netguard_pin_t pin;

    fos_netguard_verdict_t verdict =
        fos_netguard_check_url_pinned("https://Gallery.example/a.jpg", reason, sizeof(reason), &pin);
    CHECK(verdict == FOS_NETGUARD_ALLOWED, "public name: verdict %d (%s)", (int)verdict, reason);
    CHECK(pin.active, "a resolved public name is pinned");
    CHECK(pin.v4[0] == 93 && pin.v4[1] == 184 && pin.v4[2] == 216 && pin.v4[3] == 34,
          "pinned to the answer the check classified");
    CHECK(pin.host_hash == fos_netguard_host_hash("gallery.EXAMPLE"), "the hash ignores case");
    CHECK(pin.host_hash != fos_netguard_host_hash("gallery.example.evil"), "and is the name's");

    verdict = fos_netguard_check_url_pinned("http://rebind.example/", reason, sizeof(reason), &pin);
    CHECK(verdict == FOS_NETGUARD_BLOCKED, "private name: verdict %d", (int)verdict);
    CHECK(!pin.active, "nothing pinned for a block");
    CHECK(strstr(reason, "rebind.example resolves to private address 192.168.1.1") != NULL,
          "reason %s", reason);

    /* The frame connects over IPv4 only: with no IPv4 answer there is nothing
     * safe to pin, so the pinned check refuses what the plain one allows. */
    verdict = fos_netguard_check_url_pinned("http://v6only.example/", reason, sizeof(reason), &pin);
    CHECK(verdict == FOS_NETGUARD_UNRESOLVED, "v6-only name: verdict %d", (int)verdict);
    CHECK(!pin.active, "nothing pinned without an IPv4 answer");
    CHECK(fos_netguard_check_url("http://v6only.example/", reason, sizeof(reason)) ==
              FOS_NETGUARD_ALLOWED,
          "the plain check is unchanged");

    verdict = fos_netguard_check_url_pinned("http://93.184.216.34/", reason, sizeof(reason), &pin);
    CHECK(verdict == FOS_NETGUARD_ALLOWED && !pin.active, "a literal needs no pin");

    CHECK(fos_netguard_set_exempt("gallery.example", 443), "exempt should be stored");
    verdict = fos_netguard_check_url_pinned("https://gallery.example/", reason, sizeof(reason), &pin);
    CHECK(verdict == FOS_NETGUARD_ALLOWED && !pin.active, "an exempt host is not resolved");
    fos_netguard_clear_exempt();

    fos_netguard_set_policy(false);
    verdict = fos_netguard_check_url_pinned("https://gallery.example/", reason, sizeof(reason), &pin);
    CHECK(verdict == FOS_NETGUARD_ALLOWED && !pin.active, "policy off: nothing resolved or pinned");

    /* The frame's own fetch of a URL someone else chose (an OTA downloadUrl
     * off the control plane's origin): public only, whatever the scene
     * policy says, and no exemption. */
    CHECK(fos_netguard_set_exempt("rebind.example", 80), "exempt should be stored");
    verdict = fos_netguard_check_public_url("http://rebind.example/fw.bin", reason, sizeof(reason), &pin);
    CHECK(verdict == FOS_NETGUARD_BLOCKED && !pin.active, "public check, policy off: verdict %d", (int)verdict);
    verdict = fos_netguard_check_public_url("http://10.0.0.5/fw.bin", reason, sizeof(reason), &pin);
    CHECK(verdict == FOS_NETGUARD_BLOCKED, "public check, private literal: verdict %d", (int)verdict);
    verdict = fos_netguard_check_public_url("https://gallery.example/fw.bin", reason, sizeof(reason), &pin);
    CHECK(verdict == FOS_NETGUARD_ALLOWED && pin.active && pin.v4[0] == 93,
          "public check, public name: verdict %d, pinned %d", (int)verdict, (int)pin.active);
    fos_netguard_clear_exempt();

    fos_netguard_set_test_getaddrinfo(NULL);
}

static bool starts_with(const char *s, const char *prefix)
{
    return strncmp(s, prefix, strlen(prefix)) == 0;
}

static bool ends_with(const char *s, const char *suffix)
{
    size_t len = strlen(s);
    size_t suffix_len = strlen(suffix);
    return len >= suffix_len && strcmp(s + len - suffix_len, suffix) == 0;
}

static void test_block_message(void)
{
    /* docs/lan-access.md: the SPA matches the prefix to offer a link to the
     * setting, and the owner acts on the last sentence. The glue formats
     * FOS_NETGUARD_BLOCK_FMT into 224 bytes with a reason of at most 95
     * characters: both ends always survive. */
    const char *prefix = "Local network access is off for this frame";
    const char *suffix = "Turn on local network access in the frame settings.";
    char msg[224];

    snprintf(msg, sizeof(msg), FOS_NETGUARD_BLOCK_FMT, "", "192.168.1.5 is a private address");
    CHECK(strcmp(msg, "Local network access is off for this frame (192.168.1.5 is a private address). "
                      "Turn on local network access in the frame settings.") == 0, "plain: %s", msg);
    snprintf(msg, sizeof(msg), FOS_NETGUARD_BLOCK_FMT, "redirect: ", "10.0.0.1 is a private address");
    CHECK(strcmp(msg, "Local network access is off for this frame (redirect: 10.0.0.1 is a private "
                      "address). Turn on local network access in the frame settings.") == 0,
          "redirect: %s", msg);

    char long_reason[96];
    memset(long_reason, 'x', sizeof(long_reason) - 1);
    long_reason[sizeof(long_reason) - 1] = '\0';
    int written = snprintf(msg, sizeof(msg), FOS_NETGUARD_BLOCK_FMT, "redirect: ", long_reason);
    CHECK(written > 0 && (size_t)written < sizeof(msg), "longest message is %d bytes", written);
    CHECK(starts_with(msg, prefix) && ends_with(msg, suffix), "longest: %s", msg);

    /* What the scene really gets for a name that resolves privately: the
     * name and, for an IPv4 answer, the address it resolved to. */
    fos_netguard_set_policy(true);
    fos_netguard_clear_exempt();
    char reason[96] = "";
    CHECK(fos_netguard_check_url("http://localhost:8123/api", reason, sizeof(reason)) ==
              FOS_NETGUARD_BLOCKED, "localhost must be blocked");
    CHECK(starts_with(reason, "localhost resolves to"), "reason %s", reason);
    CHECK(strstr(reason, "private") != NULL, "reason %s", reason);
    if (strstr(reason, "address 127.") == NULL) {
        /* An IPv6-first resolver answers ::1 first; no dotted quad then. */
        CHECK(strcmp(reason, "localhost resolves to a private address") == 0, "reason %s", reason);
    }
    fos_netguard_set_policy(false);
}

int main(void)
{
    test_ipv4_private_ranges();
    test_ipv4_public_and_edges();
    test_unparseable_is_private();
    test_ipv6_private();
    test_ipv6_public();
    test_ipv6_malformed_is_private();
    test_url_parser();
    test_url_origin();
    test_policy_off_allows_everything();
    test_policy_on_blocks_literals();
    test_exemptions();
    test_name_resolution();
    test_unresolvable_is_not_a_block();
    test_pin();
    test_block_message();

    /* Leave the guard off: a test binary is a frame with local network access on. */
    fos_netguard_set_policy(false);
    fos_netguard_clear_exempt();

    printf("\n%d checks, %d failures\n", g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
