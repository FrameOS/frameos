// The Pico's contract walker against the conformance corpus,
// docs/cloud-frames-fixtures.json: the cases the Linux runtime, the ESP32
// firmware, the cloud and the backend replay too. Every `settings` case's
// `pico` verdict must be the walker's; the `verbs` cases check the table.
//
// Run from this folder (make does), or hand it the corpus's path.
#include <stdio.h>
#include <stdlib.h>

#include "pk_cloud_contract.h"
#include "pk_test.h"

static char *read_file(const char *path, size_t *len)
{
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    fseek(f, 0, SEEK_SET);
    char *buf = malloc((size_t)size + 1);
    if (!buf) {
        fclose(f);
        return NULL;
    }
    *len = fread(buf, 1, (size_t)size, f);
    fclose(f);
    buf[*len] = '\0';
    return buf;
}

static pk_json_slice_t slice(const char *text)
{
    pk_json_slice_t value = {text, strlen(text)};
    return value;
}

// One more piece on the end of a text: never past its room, and where it
// ends now. A test's long message is put together with this.
static size_t put(char *text, size_t cap, size_t at, const char *piece)
{
    size_t len = strlen(piece);
    if (at >= cap) {
        return at;
    }
    if (len > cap - 1 - at) {
        len = cap - 1 - at;
    }
    memcpy(text + at, piece, len);
    text[at + len] = '\0';
    return at + len;
}

static const char *verdict(const char *settings)
{
    const char *error = pk_cloud_contract_check_settings(slice(settings));
    return error ? error : "ok";
}

static void test_corpus(const char *path)
{
    size_t len = 0;
    char *text = read_file(path, &len);
    if (text == NULL) {
        fprintf(stderr, "cannot read %s\n", path);
        CHECK(text != NULL);
        return;
    }
    pk_json_slice_t cases, entry;
    pk_json_iter_t it;
    CHECK(pk_json_find(text, len, "settings", &cases) && pk_json_iter(cases, &it));
    int count = 0, taken = 0;
    while (pk_json_next(&it, NULL, &entry)) {
        pk_json_slice_t settings, expect;
        char name[200] = "?", want[48] = "";
        pk_json_slice_t name_slice;
        if (pk_json_find(entry.start, entry.len, "name", &name_slice)) {
            pk_json_as_string(name_slice, name, sizeof(name));
        }
        CHECK(pk_json_find(entry.start, entry.len, "settings", &settings));
        CHECK(pk_json_find(entry.start, entry.len, "expect.pico", &expect) &&
              pk_json_as_string(expect, want, sizeof(want)));
        const char *error = pk_cloud_contract_check_settings(settings);
        const char *got = error ? error : "ok";
        if (strcmp(got, want) != 0) fprintf(stderr, "case \"%s\": pico says %s, the corpus %s\n", name, got, want);
        CHECK(strcmp(got, want) == 0);
        count++;
        if (error == NULL) taken++;
    }
    CHECK(!it.failed);
    // The corpus is there, and some of it is this profile's to take.
    CHECK(count >= 160 && taken >= 10);

    CHECK(pk_json_find(text, len, "verbs", &cases) && pk_json_iter(cases, &it));
    count = 0;
    while (pk_json_next(&it, NULL, &entry)) {
        pk_json_slice_t value;
        char type[48] = "", want[48] = "";
        CHECK(pk_json_find(entry.start, entry.len, "type", &value) && pk_json_as_string(value, type, sizeof(type)));
        CHECK(pk_json_find(entry.start, entry.len, "expect", &value) && pk_json_as_string(value, want, sizeof(want)));
        bool unknown = pk_cloud_contract_verb(type, NULL, NULL) == PK_VERB_UNKNOWN;
        if (unknown != (strcmp(want, "unknown_verb") == 0)) fprintf(stderr, "verb %s\n", type);
        CHECK(unknown == (strcmp(want, "unknown_verb") == 0));
        count++;
    }
    CHECK(count >= 8);
    free(text);
}

static void test_verbs(void)
{
    const char *scope = "x";
    bool content = false;
    CHECK(pk_cloud_contract_verb("set_scenes", &scope, &content) == PK_VERB_SERVED);
    CHECK(scope == NULL && content);
    CHECK(pk_cloud_contract_verb("render", &scope, &content) == PK_VERB_SERVED && !content);
    CHECK(pk_cloud_contract_verb("refresh_service_settings", &scope, &content) == PK_VERB_SERVED);
    CHECK(scope != NULL && strcmp(scope, "settings:services") == 0 && content);
    // Another profile's verb is told apart from one nobody defined.
    CHECK(pk_cloud_contract_verb("scenes_patch", &scope, &content) == PK_VERB_UNSUPPORTED && content);
    CHECK(pk_cloud_contract_verb("asset_put", NULL, NULL) == PK_VERB_UNSUPPORTED);
    CHECK(pk_cloud_contract_verb("set_schedule", NULL, NULL) == PK_VERB_UNSUPPORTED);
    CHECK(pk_cloud_contract_verb("get_logs", &scope, NULL) == PK_VERB_UNSUPPORTED);
    CHECK(scope != NULL && strcmp(scope, "telemetry:logs") == 0);
    CHECK(pk_cloud_contract_verb("shell", &scope, &content) == PK_VERB_UNKNOWN && scope == NULL && !content);
    CHECK(pk_cloud_contract_verb("", NULL, NULL) == PK_VERB_UNKNOWN);
    CHECK(pk_cloud_contract_verb(NULL, NULL, NULL) == PK_VERB_UNKNOWN);

    CHECK(pk_cloud_contract_setting_allowed("rotate"));
    CHECK(pk_cloud_contract_setting_allowed("deep_sleep_on_battery"));
    CHECK(!pk_cloud_contract_setting_allowed("render_mode"));
    CHECK(!pk_cloud_contract_setting_allowed("rot"));
    CHECK(!pk_cloud_contract_setting_allowed(NULL));
}

// What a tree-building validator never sees: text that is almost JSON, a
// key spelled with an escape, a value longer than any rule allows.
static void test_text(void)
{
    CHECK_STR(verdict("{\"name\":\"Hall\"}"), "ok");
    CHECK_STR(verdict(" {\"name\":\"Hall\"} "), "invalid_settings"); // the slice is the object itself
    CHECK_STR(verdict("{\"name\":\"Hall\",}"), "invalid_settings");
    CHECK_STR(verdict("{\"name\":\"Hall\""), "invalid_settings");
    CHECK_STR(verdict("{\"name\" \"Hall\"}"), "invalid_settings");
    CHECK_STR(verdict("[\"name\"]"), "invalid_settings");
    CHECK_STR(verdict("\"name\""), "invalid_settings");
    CHECK_STR(verdict(""), "invalid_settings");
    pk_json_slice_t none = {NULL, 0};
    CHECK(pk_cloud_contract_check_settings(none) != NULL);

    // A key is itself: an escaped spelling is no key of the contract.
    CHECK_STR(verdict("{\"na\\u006de\":\"Hall\"}"), "setting_not_allowed");
    // A value's escapes are read before it is measured or matched.
    CHECK_STR(verdict("{\"timezone\":\"Europe\\/Brussels\"}"), "ok");
    CHECK_STR(verdict("{\"colors\":{\"dither\":\"w\\u0061rm\"}}"), "ok");
    CHECK_STR(verdict("{\"name\":\"\\u00e9\"}"), "ok");
    CHECK_STR(verdict("{\"name\":\"a\\u0000b\"}"), "invalid_settings");
    CHECK_STR(verdict("{\"name\":\"bad \\x escape\"}"), "invalid_settings");

    // The longest name is taken, one more is not, and neither is a string
    // far past the walker's own scratch.
    static char text[4096];
    char name[1024];
    memset(name, 'n', sizeof(name));
    name[256] = '\0';
    snprintf(text, sizeof(text), "{\"name\":\"%s\"}", name);
    CHECK_STR(verdict(text), "ok");
    name[256] = 'n';
    name[257] = '\0';
    snprintf(text, sizeof(text), "{\"name\":\"%s\"}", name);
    CHECK_STR(verdict(text), "invalid_settings");
    name[257] = 'n';
    name[1000] = '\0';
    snprintf(text, sizeof(text), "{\"name\":\"%s\"}", name);
    CHECK_STR(verdict(text), "invalid_settings");

    // Numbers as JSON writes them.
    CHECK_STR(verdict("{\"rotate\":90}"), "ok");
    CHECK_STR(verdict("{\"rotate\":9e1}"), "ok");
    CHECK_STR(verdict("{\"rotate\":90.5}"), "invalid_settings");
    CHECK_STR(verdict("{\"rotate\":\"90\"}"), "invalid_settings");
    CHECK_STR(verdict("{\"rotate\":091}"), "invalid_settings");
    CHECK_STR(verdict("{\"render_scale\":4.0001}"), "invalid_settings");
    CHECK_STR(verdict("{\"render_scale\":-0}"), "ok");
    CHECK_STR(verdict("{\"deep_sleep\":1}"), "invalid_settings");
    CHECK_STR(verdict("{\"deep_sleep\":true,\"deep_sleep\":\"yes\"}"), "invalid_settings"); // every member is checked

    // An open object is still JSON all the way down.
    CHECK_STR(verdict("{\"event_map\":[{\"event\":\"button\",\"match\":{\"a\":[1,{\"b\":null}]}}]}"), "ok");
    CHECK_STR(verdict("{\"event_map\":[{\"event\":\"button\",\"match\":{\"a\":[1,}}]}"), "invalid_settings");
    // Nested past the walker's limit: refused, never walked off the stack.
    char deep[256];
    size_t at = put(deep, sizeof(deep), 0, "{\"event_map\":[{\"event\":\"b\",\"match\":{\"a\":");
    for (int i = 0; i < 40; i++) at = put(deep, sizeof(deep), at, "[");
    for (int i = 0; i < 40; i++) at = put(deep, sizeof(deep), at, "]");
    at = put(deep, sizeof(deep), at, "}}]}");
    CHECK(at < sizeof(deep) - 1);
    CHECK_STR(verdict(deep), "invalid_settings");

    // 33 rules: one over the list's bound.
    size_t len = put(text, sizeof(text), 0, "{\"event_map\":[");
    for (int i = 0; i < 33; i++) {
        if (i) len = put(text, sizeof(text), len, ",");
        len = put(text, sizeof(text), len, "{\"event\":\"button\"}");
    }
    len = put(text, sizeof(text), len, "]}");
    CHECK(len < sizeof(text) - 1);
    CHECK_STR(verdict(text), "invalid_settings");
}

int main(int argc, char **argv)
{
    test_corpus(argc > 1 ? argv[1] : "../../../docs/cloud-frames-fixtures.json");
    test_verbs();
    test_text();
    return pk_test_result("test_pk_cloud_contract");
}
