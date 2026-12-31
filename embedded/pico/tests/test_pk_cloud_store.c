// The cloud link a Pico keeps: what `set` may put in it, what a change of
// provider takes with it, and what flash hands back after a power cut.
#include "pk_cloud_store.h"
#include "pk_test.h"

static pk_set_result_t set(pk_cloud_link_t *link, const char *key, const char *value)
{
    char message[160];
    return pk_cloud_link_set(link, key, value, message, sizeof(message));
}

static void test_set(void)
{
    pk_cloud_link_t link;
    pk_cloud_link_defaults(&link);
    CHECK(pk_cloud_link_state(&link) == PK_CLOUD_NONE);

    // A token without a provider is nothing to enroll with yet.
    CHECK(set(&link, "claim_token", "FRCT_abc") == PK_SET_OK);
    CHECK(pk_cloud_link_state(&link) == PK_CLOUD_NONE);
    CHECK(set(&link, "cloud_url", "https://cloud.frameos.net") == PK_SET_OK);
    // A new provider: nothing made for another one goes to it.
    CHECK_STR(link.claim_token, "");
    CHECK(set(&link, "claim_token", "FRCT_abc") == PK_SET_OK);
    CHECK(pk_cloud_link_state(&link) == PK_CLOUD_PENDING);
    CHECK_STR(pk_cloud_state_name(PK_CLOUD_PENDING), "pending");

    // The same provider again keeps what is there; a slash at the end is
    // not another provider.
    CHECK(set(&link, "cloud_url", "https://cloud.frameos.net/") == PK_SET_OK);
    CHECK_STR(link.cloud_url, "https://cloud.frameos.net");
    CHECK_STR(link.claim_token, "FRCT_abc");

    // Enrolled: the token is spent, the path defaults to the documented one.
    link.has_key = 1;
    memset(link.seed, 7, sizeof(link.seed));
    link.rejections = 2;
    pk_cloud_link_enrolled(&link, "FRAT_token", "0b9f3c9e-1111-4222-8333-444455556666", NULL, "");
    CHECK(pk_cloud_link_state(&link) == PK_CLOUD_ENROLLED);
    CHECK_STR(link.claim_token, "");
    CHECK_STR(link.ws_path, PK_CLOUD_DEFAULT_WS_PATH);
    CHECK(link.rejections == 0);
    pk_cloud_link_enrolled(&link, "FRAT_token", "id", "relative/path", "wss://hub.example/ws");
    CHECK_STR(link.ws_path, PK_CLOUD_DEFAULT_WS_PATH); // never pasted into a URL
    CHECK_STR(link.ws_url, "wss://hub.example/ws");
    pk_cloud_link_enrolled(&link, "FRAT_token", "id", "/hub/ws", NULL);
    CHECK_STR(link.ws_path, "/hub/ws");
    CHECK_STR(link.ws_url, "");

    // A claim token on an enrolled board is a new enrollment.
    CHECK(set(&link, "claim_token", "FRCT_again") == PK_SET_OK);
    CHECK(pk_cloud_link_state(&link) == PK_CLOUD_PENDING);
    CHECK_STR(link.access_token, "FRAT_token"); // until the new one is in
    CHECK(set(&link, "claim_token", "") == PK_SET_OK);
    CHECK(pk_cloud_link_state(&link) == PK_CLOUD_ENROLLED);

    // Another provider ends the enrollment; the key stays the board's.
    CHECK(set(&link, "cloud_url", "https://other.example") == PK_SET_OK);
    CHECK(pk_cloud_link_state(&link) == PK_CLOUD_NONE);
    CHECK_STR(link.access_token, "");
    CHECK_STR(link.frame_id, "");
    CHECK_STR(link.ws_path, "");
    CHECK(link.has_key == 1 && link.seed[0] == 7);

    // "" unlinks.
    pk_cloud_link_enrolled(&link, "FRAT_token", "id", "/ws", "");
    CHECK(set(&link, "cloud_url", "") == PK_SET_OK);
    CHECK_STR(link.cloud_url, "");
    CHECK_STR(link.access_token, "");
    CHECK(pk_cloud_link_state(&link) == PK_CLOUD_NONE);
    CHECK(link.has_key == 1);

    CHECK(set(&link, "cloud", "x") == PK_SET_UNKNOWN_KEY);
}

static void test_refusals(void)
{
    pk_cloud_link_t link;
    pk_cloud_link_defaults(&link);
    CHECK(set(&link, "cloud_url", "https://cloud.frameos.net") == PK_SET_OK);
    pk_cloud_link_enrolled(&link, "FRAT_token", "id", "/ws", "");

    // The transport rule is every client's: plain http to a local host alone.
    CHECK(set(&link, "cloud_url", "http://cloud.frameos.net") == PK_SET_INVALID);
    CHECK(set(&link, "cloud_url", "ftp://cloud.frameos.net") == PK_SET_INVALID);
    CHECK(set(&link, "cloud_url", "cloud.frameos.net") == PK_SET_INVALID);
    CHECK(set(&link, "cloud_url", "wss://cloud.frameos.net") == PK_SET_INVALID);
    // An origin, never a path the routes would be pasted behind.
    CHECK(set(&link, "cloud_url", "https://cloud.frameos.net/api") == PK_SET_INVALID);
    CHECK(set(&link, "cloud_url", "https://cloud.frameos.net?x=1") == PK_SET_INVALID);
    char big[PK_URL_LEN + 32];
    memset(big, 'a', sizeof(big) - 1);
    big[sizeof(big) - 1] = '\0';
    memcpy(big, "https://", 8);
    CHECK(set(&link, "cloud_url", big) == PK_SET_INVALID);
    // A refusal changes nothing.
    CHECK_STR(link.cloud_url, "https://cloud.frameos.net");
    CHECK(pk_cloud_link_state(&link) == PK_CLOUD_ENROLLED);

    CHECK(set(&link, "cloud_url", "http://192.168.1.20:3000") == PK_SET_OK);
    CHECK(set(&link, "cloud_url", "http://frameos.local:3000") == PK_SET_OK);

    char token[PK_CLOUD_TOKEN_LEN + 8];
    memset(token, 't', sizeof(token) - 1);
    token[sizeof(token) - 1] = '\0';
    CHECK(set(&link, "claim_token", token) == PK_SET_INVALID);
    CHECK(set(&link, "claim_token", "has space") == PK_SET_INVALID);
    CHECK(set(&link, "claim_token", "quote\"") == PK_SET_INVALID);
    CHECK(set(&link, "claim_token", "line\nbreak") == PK_SET_INVALID);
    CHECK_STR(link.claim_token, "");
    token[PK_CLOUD_TOKEN_LEN - 1] = '\0';
    CHECK(set(&link, "claim_token", token) == PK_SET_OK);

    // A message that does not fit its buffer is cut, not written past it.
    char tiny[8];
    CHECK(pk_cloud_link_set(&link, "cloud_url", "http://example.com", tiny, sizeof(tiny)) == PK_SET_INVALID);
    CHECK(strlen(tiny) == sizeof(tiny) - 1);
    CHECK(pk_cloud_link_set(&link, "cloud_url", "http://example.com", NULL, 0) == PK_SET_INVALID);
}

static void test_blob(void)
{
    pk_cloud_link_t link;
    pk_cloud_link_defaults(&link);
    char message[64];
    pk_cloud_link_set(&link, "cloud_url", "https://cloud.frameos.net", message, sizeof(message));
    pk_cloud_link_enrolled(&link, "FRAT_token", "frame-id", "/api/frames/ws", "");
    for (size_t i = 0; i < sizeof(link.seed); i++) link.seed[i] = (uint8_t)(i * 3 + 1);
    link.has_key = 1;
    link.rejections = 2;

    uint8_t blob[PK_CLOUD_BLOB_SIZE + 16];
    CHECK(pk_cloud_link_encode(&link, blob, PK_CLOUD_BLOB_SIZE - 1) == 0);
    CHECK(pk_cloud_link_encode(&link, blob, sizeof(blob)) == PK_CLOUD_BLOB_SIZE);
    CHECK(PK_CLOUD_BLOB_SIZE <= 4096); // one flash sector

    pk_cloud_link_t back;
    CHECK(pk_cloud_link_decode(blob, PK_CLOUD_BLOB_SIZE, &back));
    CHECK(memcmp(&back, &link, sizeof(link)) == 0);

    // Too short, erased, another version, one bit off: no link, the defaults.
    CHECK(!pk_cloud_link_decode(blob, PK_CLOUD_BLOB_SIZE - 1, &back));
    uint8_t erased[PK_CLOUD_BLOB_SIZE];
    memset(erased, 0xFF, sizeof(erased));
    memset(&back, 1, sizeof(back));
    CHECK(!pk_cloud_link_decode(erased, sizeof(erased), &back));
    CHECK(back.cloud_url[0] == '\0' && back.has_key == 0);
    uint8_t other[PK_CLOUD_BLOB_SIZE];
    memcpy(other, blob, sizeof(other));
    other[4] ^= 0x02;
    CHECK(!pk_cloud_link_decode(other, sizeof(other), &back));
    for (size_t at = 8; at < PK_CLOUD_BLOB_SIZE; at += 37) {
        memcpy(other, blob, sizeof(other));
        other[at] ^= 0x10;
        CHECK(!pk_cloud_link_decode(other, sizeof(other), &back));
    }
    CHECK(!pk_cloud_link_decode(NULL, PK_CLOUD_BLOB_SIZE, &back));

    // A blob whose strings have no end (a checksum made over them all the
    // same) is read with one.
    pk_cloud_link_t full;
    memset(&full, 'x', sizeof(full));
    CHECK(pk_cloud_link_encode(&full, blob, sizeof(blob)) == PK_CLOUD_BLOB_SIZE);
    CHECK(pk_cloud_link_decode(blob, PK_CLOUD_BLOB_SIZE, &back));
    CHECK(strlen(back.cloud_url) == sizeof(back.cloud_url) - 1);
    CHECK(strlen(back.access_token) == sizeof(back.access_token) - 1);
    CHECK(strlen(back.ws_url) == sizeof(back.ws_url) - 1);
}

int main(void)
{
    test_set();
    test_refusals();
    test_blob();
    return pk_test_result("test_pk_cloud_store");
}
