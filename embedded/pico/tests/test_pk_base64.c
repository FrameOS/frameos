// Base64 against RFC 4648's vectors, and against what is not base64.
#include "pk_base64.h"
#include "pk_test.h"

static void encodes(const char *plain, const char *encoded)
{
    char out[64];
    size_t len = pk_base64_encode((const uint8_t *)plain, strlen(plain), out, sizeof(out));
    CHECK(len == strlen(encoded));
    CHECK_STR(out, encoded);

    uint8_t back[64];
    size_t back_len = 99;
    CHECK(pk_base64_decode_strict(encoded, strlen(encoded), back, sizeof(back), &back_len));
    CHECK(back_len == strlen(plain));
    CHECK(memcmp(back, plain, back_len) == 0);
}

static bool decodes(const char *text)
{
    uint8_t out[64];
    size_t len = 0;
    return pk_base64_decode_strict(text, strlen(text), out, sizeof(out), &len);
}

int main(void)
{
    encodes("", "");
    encodes("f", "Zg==");
    encodes("fo", "Zm8=");
    encodes("foo", "Zm9v");
    encodes("foob", "Zm9vYg==");
    encodes("fooba", "Zm9vYmE=");
    encodes("foobar", "Zm9vYmFy");

    // Every byte value, both ways.
    uint8_t all[256];
    for (int i = 0; i < 256; i++) all[i] = (uint8_t)i;
    char text[PK_BASE64_ENCODED_LEN(256) + 1];
    CHECK(pk_base64_encode(all, sizeof(all), text, sizeof(text)) == PK_BASE64_ENCODED_LEN(256));
    uint8_t back[256];
    size_t back_len = 0;
    CHECK(pk_base64_decode_strict(text, strlen(text), back, sizeof(back), &back_len) && back_len == 256);
    CHECK(memcmp(all, back, 256) == 0);

    // A buffer one short of the text and its terminator holds nothing.
    char small[8];
    CHECK(pk_base64_encode((const uint8_t *)"foob", 4, small, sizeof(small)) == 0);
    CHECK_STR(small, "");
    char exact[9];
    CHECK(pk_base64_encode((const uint8_t *)"foob", 4, exact, sizeof(exact)) == 8);

    // What no encoder writes.
    CHECK(!decodes("Zg="));      // not a multiple of four
    CHECK(!decodes("Zg=a"));     // padding in the middle of a group
    CHECK(!decodes("Zg==Zg=="));  // padding before the end
    CHECK(!decodes("Z*9v"));     // outside the alphabet
    CHECK(!decodes("Zm9-"));     // the URL alphabet is another encoding
    CHECK(!decodes("Zh=="));     // bits left over behind the last byte
    CHECK(!decodes("Zm9="));     // and behind the last two
    CHECK(!decodes("===="));
    CHECK(decodes("Zm8="));

    // A result longer than the room for it.
    uint8_t two[2];
    size_t len = 7;
    CHECK(!pk_base64_decode_strict("Zm9v", 4, two, sizeof(two), &len));
    CHECK(pk_base64_decode_strict("Zm8=", 4, two, sizeof(two), &len) && len == 2);

    return pk_test_result("test_pk_base64");
}
