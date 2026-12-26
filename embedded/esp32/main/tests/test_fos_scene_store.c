/* Host test of fos_scene_store.c: one scene at a time against a temporary
 * directory, standing in for /state.
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain -I$IDF_PATH/components/json/cJSON \
 *      $IDF_PATH/components/json/cJSON/cJSON.c main/fos_json_guard.c \
 *      main/fos_scene_store.c main/tests/test_fos_scene_store.c -lm -o t && ./t
 *
 * Run by backend/app/tasks/tests/test_esp32_scene_store.py.
 */
#define _DEFAULT_SOURCE
#define _POSIX_C_SOURCE 200809L
#define _DARWIN_C_SOURCE
#include <dirent.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "cJSON.h"
#include "fos_scene_store.h"

static int checks = 0;
static int failures = 0;

#define CHECK(cond)                                                              \
    do {                                                                         \
        checks++;                                                                \
        if (!(cond)) {                                                           \
            failures++;                                                          \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);               \
        }                                                                        \
    } while (0)

static char s_dir[128];

static void fresh_dir(void)
{
    DIR *d = opendir(s_dir);
    if (d != NULL) {
        struct dirent *item;
        while ((item = readdir(d)) != NULL) {
            if (item->d_name[0] == '.') continue;
            char path[sizeof(s_dir) + 1 + sizeof(item->d_name)];
            snprintf(path, sizeof(path), "%s/%s", s_dir, item->d_name);
            remove(path);
        }
        closedir(d);
    }
    /* Removed behind its back, as a wipe does: the store forgets its files. */
    fos_scene_store_forget();
}

static long slot_file_size(int slot)
{
    char path[160];
    fos_scene_store_slot_path(slot, path, sizeof(path));
    struct stat st;
    return stat(path, &st) == 0 ? (long)st.st_size : -1;
}

static long named_file_size(const char *name)
{
    char path[160];
    snprintf(path, sizeof(path), "%s/%s", s_dir, name);
    struct stat st;
    return stat(path, &st) == 0 ? (long)st.st_size : -1;
}

static bool file_exists(const char *name)
{
    char path[160];
    snprintf(path, sizeof(path), "%s/%s", s_dir, name);
    struct stat st;
    return stat(path, &st) == 0;
}

static void write_text(const char *name, const char *text)
{
    char path[160];
    snprintf(path, sizeof(path), "%s/%s", s_dir, name);
    FILE *f = fopen(path, "wb");
    fputs(text, f);
    fclose(f);
}

static bool slot_file_exists(int slot)
{
    char path[160];
    fos_scene_store_slot_path(slot, path, sizeof(path));
    struct stat st;
    return stat(path, &st) == 0;
}

/* The index's entries, as fos_scenes.c reads them. */
typedef struct {
    char id[FOS_SCENE_STORE_ID_LEN];
    int slot;
    size_t bytes;
} entry_t;

static int read_entries(entry_t *out, int max)
{
    cJSON *index = fos_scene_store_read_index();
    if (index == NULL) return -1;
    int count = 0;
    const cJSON *entry = NULL;
    cJSON_ArrayForEach(entry, cJSON_GetObjectItem(index, "scenes")) {
        if (count >= max) break;
        snprintf(out[count].id, sizeof(out[count].id), "%s", cJSON_GetObjectItem(entry, "id")->valuestring);
        out[count].slot = fos_scene_store_entry_slot(entry);
        out[count].bytes = (size_t)cJSON_GetObjectItem(entry, "bytes")->valueint;
        count++;
    }
    cJSON_Delete(index);
    return count;
}

static fos_scene_store_err_t put_one(const char *json, fos_scene_store_result_t *result)
{
    fos_scene_store_put_t put = {json, strlen(json)};
    fos_scene_store_change_t change = {.puts = &put, .put_count = 1};
    return fos_scene_store_apply(&change, result, NULL, NULL);
}

static int slot_of(const char *id)
{
    entry_t entries[FOS_SCENE_STORE_SLOTS];
    int count = read_entries(entries, FOS_SCENE_STORE_SLOTS);
    for (int i = 0; i < count; i++) {
        if (strcmp(entries[i].id, id) == 0) return entries[i].slot;
    }
    return -1;
}

static void test_add_list_read(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    CHECK(put_one("{\"id\":\"a\",\"name\":\"Alpha \\\"x\\\"\",\"refreshInterval\":30,\"nodes\":[{\"x\":\"}{\"}]}", &result) == FOS_SCENE_STORE_OK);
    CHECK(result.scene_count == 1);
    CHECK(strcmp(result.first_put_id, "a") == 0);
    CHECK(put_one("{\"name\":\"Beta\",\"id\":\"b\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(result.scene_count == 2);
    entry_t entries[FOS_SCENE_STORE_SLOTS];
    int count = read_entries(entries, FOS_SCENE_STORE_SLOTS);
    CHECK(count == 2);
    CHECK(strcmp(entries[0].id, "a") == 0 && strcmp(entries[1].id, "b") == 0);
    size_t len = 0;
    char *body = fos_scene_store_read_scene("b", &len);
    CHECK(body != NULL && len == strlen("{\"name\":\"Beta\",\"id\":\"b\"}"));
    free(body);
    CHECK(fos_scene_store_read_scene("c", &len) == NULL);

    cJSON *tree = fos_scene_store_read_index();
    CHECK(cJSON_GetArraySize(cJSON_GetObjectItem(tree, "scenes")) == 2);
    const cJSON *first = cJSON_GetArrayItem(cJSON_GetObjectItem(tree, "scenes"), 0);
    CHECK(strcmp(cJSON_GetObjectItem(first, "name")->valuestring, "Alpha \"x\"") == 0);
    CHECK(cJSON_GetObjectItem(first, "refreshInterval")->valuedouble == 30);
    CHECK(cJSON_GetObjectItem(first, "bytes")->valueint > 0);
    CHECK(strcmp(cJSON_GetObjectItem(tree, "default")->valuestring, "a") == 0);
    cJSON_Delete(tree);
}

typedef struct {
    size_t total, len, stop_after;
    char text[512];
} streamed_t;
static int s_stream_locked;

static void stream_lock(bool take)
{
    s_stream_locked += take ? 1 : -1;
}

static void stream_begin(void *ctx, size_t total)
{
    ((streamed_t *)ctx)->total = total;
}

static bool stream_write(void *ctx, const char *data, size_t len)
{
    streamed_t *out = ctx;
    CHECK(s_stream_locked == 0); /* a send may wait on the network */
    if (out->stop_after > 0 && out->len + len > out->stop_after) return false;
    memcpy(out->text + out->len, data, len);
    out->len += len;
    return true;
}

/* A set sent on a scene at a time: the array the scenes were put as, its
 * length said first, and never an end to one that is not whole. */
static void test_stream(void)
{
    static const fos_scenes_out_t sink = {stream_begin, stream_write};
    fresh_dir();
    streamed_t none = {0};
    CHECK(fos_scene_store_stream(NULL, &sink, &none, stream_lock) == FOS_SCENE_STORE_OK);
    CHECK(none.total == 2 && strcmp(none.text, "[]") == 0);

    fos_scene_store_result_t result;
    CHECK(put_one("{\"id\":\"a\",\"name\":\"one\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(put_one("{\"id\":\"b\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(put_one("{\"id\":\"c\"}", &result) == FOS_SCENE_STORE_OK);
    cJSON *index = fos_scene_store_read_index();
    streamed_t all = {0};
    CHECK(fos_scene_store_stream(index, &sink, &all, stream_lock) == FOS_SCENE_STORE_OK);
    CHECK(strcmp(all.text, "[{\"id\":\"a\",\"name\":\"one\"},{\"id\":\"b\"},{\"id\":\"c\"}]") == 0);
    CHECK(all.total == all.len);

    streamed_t cut = {.stop_after = 26};
    CHECK(fos_scene_store_stream(index, &sink, &cut, NULL) == FOS_SCENE_STORE_ERR_INVALID);

    char path[160];
    fos_scene_store_slot_path(slot_of("b"), path, sizeof(path));
    FILE *f = fopen(path, "wb");
    fputs("{}", f);
    fclose(f);
    streamed_t changed = {0};
    CHECK(fos_scene_store_stream(index, &sink, &changed, stream_lock) == FOS_SCENE_STORE_ERR_IO);
    CHECK(changed.len < changed.total && s_stream_locked == 0);
    unlink(path);
    streamed_t gone = {0};
    CHECK(fos_scene_store_stream(index, &sink, &gone, stream_lock) == FOS_SCENE_STORE_ERR_IO);
    cJSON_Delete(index);
}

static void test_replace_writes_new_slot_keeps_old_until_sweep(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    CHECK(put_one("{\"id\":\"a\",\"name\":\"one\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(put_one("{\"id\":\"b\"}", &result) == FOS_SCENE_STORE_OK);
    int old_slot = slot_of("a");
    CHECK(put_one("{\"id\":\"a\",\"name\":\"two\"}", &result) == FOS_SCENE_STORE_OK);
    int new_slot = slot_of("a");
    CHECK(new_slot != old_slot);
    CHECK(slot_file_exists(old_slot) && slot_file_exists(new_slot));
    /* Order and count are unchanged; the content is the new one. */
    CHECK(result.scene_count == 2);
    size_t len = 0;
    char *body = fos_scene_store_read_scene("a", &len);
    CHECK(body != NULL && strstr(body, "two") != NULL);
    free(body);
    /* A slot that still has a file is not reused before the sweep. */
    CHECK(put_one("{\"id\":\"c\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(slot_of("c") != old_slot);
    fos_scene_store_sweep();
    /* Emptied and kept: the next put opens a file that is there. */
    CHECK(slot_file_size(old_slot) == 0);
    CHECK(slot_file_exists(new_slot));
    CHECK(slot_file_exists(slot_of("b")));
    /* And after it, it is. */
    CHECK(put_one("{\"id\":\"d\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(slot_of("d") == old_slot);
}

static void dropped_cb(const char *id, void *ctx)
{
    char *out = ctx;
    strcat(out, id);
    strcat(out, ";");
}

static void test_delete(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    put_one("{\"id\":\"a\"}", &result);
    put_one("{\"id\":\"b\"}", &result);
    char dropped[64] = "";
    fos_scene_store_change_t remove_a = {.remove_id = "a"};
    CHECK(fos_scene_store_apply(&remove_a, &result, dropped_cb, dropped) == FOS_SCENE_STORE_OK);
    CHECK(strcmp(dropped, "a;") == 0);
    CHECK(slot_of("a") == -1);
    CHECK(result.scene_count == 1);
    cJSON *tree = fos_scene_store_read_index();
    CHECK(strcmp(cJSON_GetObjectItem(tree, "default")->valuestring, "b") == 0);
    cJSON_Delete(tree);
    /* Nothing by that name, and never the last scene. */
    fos_scene_store_change_t remove_missing = {.remove_id = "zzz"};
    CHECK(fos_scene_store_apply(&remove_missing, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_NOT_FOUND);
    fos_scene_store_change_t remove_last = {.remove_id = "b"};
    CHECK(fos_scene_store_apply(&remove_last, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_LAST_SCENE);
    CHECK(slot_of("b") != -1);
}

static void test_patch_order_membership_source(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    put_one("{\"id\":\"a\"}", &result);
    put_one("{\"id\":\"b\"}", &result);
    put_one("{\"id\":\"c\"}", &result);
    fos_scene_store_put_t puts[] = {{"{\"id\":\"b\",\"name\":\"new b\"}", strlen("{\"id\":\"b\",\"name\":\"new b\"}")},
                                    {"{\"id\":\"d\"}", strlen("{\"id\":\"d\"}")}};
    const char *order_ids[] = {"d", "b", "a"};
    cJSON *order = cJSON_CreateStringArray(order_ids, 3);
    char dropped[64] = "";
    fos_scene_store_change_t patch = {.puts = puts, .put_count = 2, .order = order, .source = "cloud"};
    CHECK(fos_scene_store_apply(&patch, &result, dropped_cb, dropped) == FOS_SCENE_STORE_OK);
    CHECK(strcmp(dropped, "c;") == 0);
    CHECK(result.scene_count == 3);
    cJSON *tree = fos_scene_store_read_index();
    const cJSON *scenes = cJSON_GetObjectItem(tree, "scenes");
    CHECK(strcmp(cJSON_GetObjectItem(cJSON_GetArrayItem(scenes, 0), "id")->valuestring, "d") == 0);
    CHECK(strcmp(cJSON_GetObjectItem(cJSON_GetArrayItem(scenes, 2), "id")->valuestring, "a") == 0);
    CHECK(strcmp(cJSON_GetObjectItem(tree, "default")->valuestring, "d") == 0);
    CHECK(strcmp(cJSON_GetObjectItem(tree, "source")->valuestring, "cloud") == 0);
    cJSON_Delete(tree);
    /* An order naming a scene neither stored nor put changes nothing. */
    int b_slot = slot_of("b");
    fos_scene_store_put_t put_e = {"{\"id\":\"e\"}", strlen("{\"id\":\"e\"}")};
    const char *bad_ids[] = {"e", "ghost"};
    cJSON *bad_order = cJSON_CreateStringArray(bad_ids, 2);
    fos_scene_store_change_t bad = {.puts = &put_e, .put_count = 1, .order = bad_order};
    CHECK(fos_scene_store_apply(&bad, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_MISSING_SCENE);
    CHECK(slot_of("e") == -1);
    CHECK(slot_of("b") == b_slot);
    /* Its file went with it (the failed op's slot is free again). */
    int files = 0;
    for (int slot = 0; slot < FOS_SCENE_STORE_SLOTS; slot++) files += slot_file_exists(slot);
    CHECK(files == 5); /* a, b, d, and until the sweep the old b and the dropped c */
    /* The same order twice is a missing scene too. */
    const char *dup_ids[] = {"a", "a"};
    cJSON *dup_order = cJSON_CreateStringArray(dup_ids, 2);
    fos_scene_store_change_t dup = {.order = dup_order};
    CHECK(fos_scene_store_apply(&dup, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_MISSING_SCENE);
    /* An empty order is no scenes at all, and an id that is not a string is
     * no scene. */
    cJSON *empty_order = cJSON_CreateArray();
    fos_scene_store_change_t empty = {.order = empty_order};
    CHECK(fos_scene_store_apply(&empty, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_LAST_SCENE);
    cJSON *odd_order = cJSON_Parse("[\"a\", 7]");
    fos_scene_store_change_t odd = {.order = odd_order};
    CHECK(fos_scene_store_apply(&odd, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_MISSING_SCENE);
    cJSON_Delete(order);
    cJSON_Delete(bad_order);
    cJSON_Delete(dup_order);
    cJSON_Delete(empty_order);
    cJSON_Delete(odd_order);
}

static void test_patch_from_a_tree(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    put_one("{\"id\":\"a\"}", &result);
    put_one("{\"id\":\"b\"}", &result);
    /* A control plane's message is a tree already: its scenes are printed for
     * their files, and the order is its array of ids. */
    cJSON *message = cJSON_Parse("{\"put\":[{\"id\":\"b\",\"name\":\"B\"},{\"id\":\"c\"}],"
                                 "\"order\":[\"c\",\"b\",\"a\"]}");
    char dropped[64] = "";
    fos_scene_store_change_t patch = {
        .put_items = cJSON_GetObjectItem(message, "put"),
        .order = cJSON_GetObjectItem(message, "order"),
    };
    CHECK(fos_scene_store_apply(&patch, &result, dropped_cb, dropped) == FOS_SCENE_STORE_OK);
    CHECK(dropped[0] == '\0');
    CHECK(result.scene_count == 3);
    CHECK(result.put_bytes == strlen("{\"id\":\"b\",\"name\":\"B\"}") + strlen("{\"id\":\"c\"}"));
    CHECK(strcmp(result.first_put_id, "b") == 0);
    entry_t entries[4];
    CHECK(read_entries(entries, 4) == 3);
    CHECK(strcmp(entries[0].id, "c") == 0 && strcmp(entries[1].id, "b") == 0 && strcmp(entries[2].id, "a") == 0);
    size_t len = 0;
    char *body = fos_scene_store_read_scene("b", &len);
    CHECK(body != NULL && strcmp(body, "{\"id\":\"b\",\"name\":\"B\"}") == 0);
    free(body);
    /* A scene that is not an object is refused like a broken one. */
    cJSON *bad = cJSON_Parse("{\"put\":[\"nope\"],\"order\":[\"a\"]}");
    fos_scene_store_change_t refused = {
        .put_items = cJSON_GetObjectItem(bad, "put"),
        .order = cJSON_GetObjectItem(bad, "order"),
    };
    CHECK(fos_scene_store_apply(&refused, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_INVALID);
    cJSON_Delete(bad);
    cJSON_Delete(message);
}

static void test_invalid_scenes(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    const char *bad[] = {
        "not json",
        "[{\"id\":\"a\"}]",               /* an array: use upload-scenes */
        "{\"id\":12}",                    /* id not a string */
        "{\"name\":\"no id\"}",
        "{\"id\":\"a\"",                  /* cut short */
        "{\"id\":\"a\"}{\"id\":\"b\"}",   /* two objects */
        "{\"id\":\"\"}",
    };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
        CHECK(put_one(bad[i], &result) == FOS_SCENE_STORE_ERR_INVALID);
    }
    CHECK(read_entries((entry_t[1]){0}, 1) == -1);
    /* An id that would not fit is refused, not cut short. */
    char long_id[FOS_SCENE_STORE_ID_LEN + 32];
    memset(long_id, 'x', sizeof(long_id) - 1);
    long_id[sizeof(long_id) - 1] = '\0';
    char long_scene[sizeof(long_id) + 32];
    snprintf(long_scene, sizeof(long_scene), "{\"id\":\"%s\"}", long_id);
    CHECK(put_one(long_scene, &result) == FOS_SCENE_STORE_ERR_INVALID);
    /* White space around one object is fine. */
    CHECK(put_one("  {\"id\":\"a\"}\n", &result) == FOS_SCENE_STORE_OK);
}

static void test_slots_run_out(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    char json[64];
    /* As many scenes as a set holds, and not one more. */
    for (int i = 0; i < FOS_SCENE_STORE_SCENES; i++) {
        snprintf(json, sizeof(json), "{\"id\":\"s%d\"}", i);
        CHECK(put_one(json, &result) == FOS_SCENE_STORE_OK);
    }
    CHECK(put_one("{\"id\":\"one-too-many\"}", &result) == FOS_SCENE_STORE_ERR_NO_SLOTS);
    entry_t entries[FOS_SCENE_STORE_SCENES + 1];
    CHECK(read_entries(entries, FOS_SCENE_STORE_SCENES + 1) == FOS_SCENE_STORE_SCENES);
    /* A full set replaced whole fits beside itself: twice the slots. */
    for (int i = 0; i < FOS_SCENE_STORE_SCENES; i++) {
        snprintf(json, sizeof(json), "{\"id\":\"s%d\",\"v\":2}", i);
        CHECK(put_one(json, &result) == FOS_SCENE_STORE_OK);
    }
    /* A replaced scene's file stays until the sweep: no slot is left now. */
    CHECK(put_one("{\"id\":\"s3\",\"name\":\"x\"}", &result) == FOS_SCENE_STORE_ERR_NO_SLOTS);
    fos_scene_store_sweep();
    CHECK(put_one("{\"id\":\"s3\",\"name\":\"x\"}", &result) == FOS_SCENE_STORE_OK);
    /* A whole set of one too many is refused before anything is written. */
    fos_scene_store_put_t many[FOS_SCENE_STORE_SCENES + 1];
    static char texts[FOS_SCENE_STORE_SCENES + 1][24];
    for (int i = 0; i <= FOS_SCENE_STORE_SCENES; i++) {
        snprintf(texts[i], sizeof(texts[i]), "{\"id\":\"m%d\"}", i);
        many[i] = (fos_scene_store_put_t){texts[i], strlen(texts[i])};
    }
    fos_scene_store_change_t all = {.puts = many, .put_count = FOS_SCENE_STORE_SCENES + 1, .replace_all = true};
    CHECK(fos_scene_store_apply(&all, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_NO_SLOTS);
    fos_scene_store_set_result_t set;
    CHECK(fos_scene_store_apply_set(many, FOS_SCENE_STORE_SCENES + 1, NULL, &set, NULL, NULL) ==
          FOS_SCENE_STORE_ERR_NO_SLOTS);
    CHECK(read_entries(entries, FOS_SCENE_STORE_SCENES + 1) == FOS_SCENE_STORE_SCENES);
}

static void test_repoint(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    put_one("{\"id\":\"a\",\"name\":\"good\"}", &result);
    int good_slot = slot_of("a");
    put_one("{\"id\":\"a\",\"name\":\"broken\"}", &result);
    CHECK(fos_scene_store_repoint("a", good_slot) == FOS_SCENE_STORE_OK);
    size_t len = 0;
    char *body = fos_scene_store_read_scene("a", &len);
    CHECK(body != NULL && strstr(body, "good") != NULL);
    free(body);
    entry_t entries[2];
    CHECK(read_entries(entries, 2) == 1);
    CHECK(entries[0].bytes == strlen("{\"id\":\"a\",\"name\":\"good\"}"));
    CHECK(fos_scene_store_repoint("zzz", good_slot) == FOS_SCENE_STORE_ERR_NOT_FOUND);
}

static void test_sweep_needs_a_good_index(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    put_one("{\"id\":\"a\"}", &result);
    int slot = slot_of("a");
    char path[160];
    snprintf(path, sizeof(path), "%s/%s", s_dir, FOS_SCENE_STORE_INDEX_NAME);
    /* Damaged: every slot file stays. */
    FILE *f = fopen(path, "wb");
    fputs("{broken", f);
    fclose(f);
    fos_scene_store_sweep();
    CHECK(slot_file_exists(slot));
    /* Gone: every slot file stays too. */
    remove(path);
    fos_scene_store_sweep();
    CHECK(slot_file_exists(slot));
}

/* An index that is there and cannot be read: a put or a removal over it
 * would write an index of its own scenes alone, and the sweep would empty
 * the rest (the SenseCAP Indicator, 2026-12-18). Refused; a whole set is
 * not, and no index at all is a first set. */
static void test_a_change_over_an_unreadable_index_is_refused(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    put_one("{\"id\":\"a\"}", &result);
    put_one("{\"id\":\"b\"}", &result);
    int slot_a = slot_of("a");
    int slot_b = slot_of("b");
    write_text(FOS_SCENE_STORE_INDEX_NAME, "{\"scenes\":[{\"id\":\"a\",\"sl");
    write_text(FOS_SCENE_STORE_INDEX_TMP_NAME, "");
    CHECK(read_entries((entry_t[2]){0}, 2) == -1);
    CHECK(put_one("{\"id\":\"c\"}", &result) == FOS_SCENE_STORE_ERR_IO);
    fos_scene_store_change_t removal = {.remove_id = "a"};
    CHECK(fos_scene_store_apply(&removal, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_IO);
    /* Nothing written over it, nothing swept. */
    CHECK(read_entries((entry_t[2]){0}, 2) == -1);
    fos_scene_store_sweep();
    CHECK(slot_file_exists(slot_a) && slot_file_exists(slot_b));
    /* Only the copy, unreadable: the same. */
    char path[160];
    snprintf(path, sizeof(path), "%s/%s", s_dir, FOS_SCENE_STORE_INDEX_NAME);
    remove(path);
    CHECK(put_one("{\"id\":\"c\"}", &result) == FOS_SCENE_STORE_ERR_IO);
    /* A whole set is taken: it names every scene. */
    const char *payload = "[{\"id\":\"x\"}]";
    fos_scene_store_put_t puts[] = {{payload + 1, 10}};
    fos_scene_store_change_t all = {.puts = puts, .put_count = 1, .replace_all = true};
    CHECK(fos_scene_store_apply(&all, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(slot_of("x") != -1);
    /* No index at all: a first set. */
    fos_scene_store_remove_index();
    CHECK(put_one("{\"id\":\"d\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(slot_of("d") != -1);
}

static void test_recover_index_after_power_cut(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    put_one("{\"id\":\"a\"}", &result);
    /* The copy is written first and stays: it is the change made. */
    CHECK(file_exists(FOS_SCENE_STORE_INDEX_TMP_NAME));
    put_one("{\"id\":\"b\"}", &result);
    /* A power cut while the index was rewritten in place: torn. Readers take
     * the copy, which holds both scenes. */
    write_text(FOS_SCENE_STORE_INDEX_NAME, "{\"scenes\":[{\"id\":\"a\",\"sl");
    CHECK(read_entries((entry_t[2]){0}, 2) == 2);
    CHECK(slot_of("b") != -1);
    /* And the boot puts it back in place. */
    CHECK(fos_scene_store_recover_index());
    CHECK(fos_scene_store_index_whole());
    CHECK(file_exists(FOS_SCENE_STORE_INDEX_NAME));
    CHECK(read_entries((entry_t[2]){0}, 2) == 2);
    /* Nothing to do when the index is whole. */
    CHECK(!fos_scene_store_recover_index());
    CHECK(fos_scene_store_index_whole());
    /* Gone (firmware before 2026.11.6 removed it, then renamed the tmp): the
     * copy too. */
    char path[160];
    char tmp[160];
    snprintf(path, sizeof(path), "%s/%s", s_dir, FOS_SCENE_STORE_INDEX_NAME);
    snprintf(tmp, sizeof(tmp), "%s/%s", s_dir, FOS_SCENE_STORE_INDEX_TMP_NAME);
    put_one("{\"id\":\"c\"}", &result);
    remove(tmp);
    rename(path, tmp);
    CHECK(slot_of("c") != -1);
    CHECK(fos_scene_store_recover_index());
    CHECK(slot_of("c") != -1);
    /* No index and no copy: a removed index is gone, not taken from a copy. */
    fos_scene_store_remove_index();
    CHECK(read_entries((entry_t[1]){0}, 1) == -1);
    CHECK(!fos_scene_store_recover_index());
    CHECK(!fos_scene_store_index_whole());
}

static void test_the_store_knows_its_slot_files(void)
{
    /* A lookup by name walks every block of a SPIFFS partition (about half a
     * second on 24 MB), so the store lists the directory once, the first
     * time it needs to know, and stops asking flash which slot files exist:
     * from there it wrote and removed them all. */
    fresh_dir();
    fos_scene_store_result_t result;
    put_one("{\"id\":\"a\"}", &result);
    /* A boot: what a crash left is there before the store looks. A file
     * nobody names is kept out of use, it may be one a reader still holds. */
    int next = 1;
    char name[32];
    snprintf(name, sizeof(name), "scene-%d.json", next);
    write_text(name, "{\"id\":\"held\"}");
    write_text(FOS_SCENE_STORE_SLOT_TMP_NAME, "{\"id\":\"half\"");
    /* Names that are not a slot's are nobody's business. */
    write_text("scene-1.json.bak", "x");
    write_text("scene-01.json", "x");
    write_text("scene-999.json", "x");
    fos_scene_store_forget();
    CHECK(put_one("{\"id\":\"b\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(slot_of("b") != next);
    /* The boot's sweep empties what nobody names and removes an old slot
     * tmp. */
    fos_scene_store_sweep();
    CHECK(slot_file_size(next) == 0);
    CHECK(!file_exists(FOS_SCENE_STORE_SLOT_TMP_NAME));
    CHECK(file_exists("scene-1.json.bak") && file_exists("scene-01.json") && file_exists("scene-999.json"));
    CHECK(slot_file_exists(slot_of("a")) && slot_file_exists(slot_of("b")));
    /* A slot the store retired stays out of use until the sweep, which
     * empties it and keeps the file: the next put opens a file that is there
     * (a lookup that finds it) instead of creating one (two that walk the
     * whole partition). */
    int retired = slot_of("a");
    CHECK(put_one("{\"id\":\"a\",\"name\":\"two\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(put_one("{\"id\":\"c\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(slot_of("a") != retired && slot_of("c") != retired);
    CHECK(slot_file_size(retired) > 0);
    fos_scene_store_sweep();
    CHECK(slot_file_size(retired) == 0);
    CHECK(put_one("{\"id\":\"d\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(slot_of("d") == retired);
    CHECK(slot_file_size(retired) == (long)strlen("{\"id\":\"d\"}"));
    size_t len = 0;
    char *body = fos_scene_store_read_scene("d", &len);
    CHECK(body != NULL && strcmp(body, "{\"id\":\"d\"}") == 0);
    free(body);
    /* A whole set starts over from empty files: no slot holds a scene. */
    fos_scene_store_remove_slots();
    int scenes = 0;
    for (int slot = 0; slot < FOS_SCENE_STORE_SLOTS; slot++) scenes += slot_file_size(slot) > 0;
    CHECK(scenes == 0);
    /* And a whole set written over them uses those files first. */
    fos_scene_store_put_t two[] = {{"{\"id\":\"x\"}", 10}, {"{\"id\":\"y\"}", 10}};
    fos_scene_store_change_t all = {.puts = two, .put_count = 2, .replace_all = true};
    CHECK(fos_scene_store_apply(&all, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(slot_file_size(slot_of("x")) == 10 && slot_file_size(slot_of("y")) == 10);
    /* Never two scenes in one file, spare or not. */
    CHECK(slot_of("x") != slot_of("y"));
    /* A slot is written straight to its name: no slot tmp. */
    CHECK(!file_exists(FOS_SCENE_STORE_SLOT_TMP_NAME));
}

static int s_freed = 0;
static void count_freed(void) { s_freed++; }

/* On LittleFS the slot files lie in a folder of their own (fos_state_fs.h):
 * the store writes, lists, empties and reads them there, and the index stays
 * where it was. */
static void test_slots_in_a_folder_of_their_own(void)
{
    fresh_dir();
    char slots[160];
    snprintf(slots, sizeof(slots), "%s/s", s_dir);
    mkdir(slots, 0700);
    fos_scene_store_set_slots_dir(slots);
    fos_scene_store_hooks_t hooks = {.freed = count_freed};
    fos_scene_store_set_hooks(&hooks);
    s_freed = 0;
    fos_scene_store_result_t result;
    CHECK(put_one("{\"id\":\"a\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(put_one("{\"id\":\"b\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(slot_file_exists(slot_of("a")) && file_exists(FOS_SCENE_STORE_INDEX_NAME));
    char name[32];
    snprintf(name, sizeof(name), "scene-%d.json", slot_of("a"));
    CHECK(!file_exists(name));
    CHECK(s_freed == 0);
    /* A boot finds them there, and a replaced scene's old file is emptied. */
    int retired = slot_of("a");
    fos_scene_store_forget();
    CHECK(put_one("{\"id\":\"a\",\"name\":\"two\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(slot_of("a") != retired);
    fos_scene_store_sweep();
    CHECK(slot_file_size(retired) == 0 && s_freed == 1);
    size_t len = 0;
    char *body = fos_scene_store_read_scene("b", &len);
    CHECK(body != NULL && strcmp(body, "{\"id\":\"b\"}") == 0);
    free(body);
    for (int slot = 0; slot < FOS_SCENE_STORE_SLOTS; slot++) {
        char path[192];
        fos_scene_store_slot_path(slot, path, sizeof(path));
        remove(path);
    }
    rmdir(slots);
    fos_scene_store_set_slots_dir(NULL);
    fos_scene_store_hooks_t none = {0};
    fos_scene_store_set_hooks(&none);
}

static void test_old_index_without_bytes(void)
{
    fresh_dir();
    char path[160];
    snprintf(path, sizeof(path), "%s/%s", s_dir, FOS_SCENE_STORE_INDEX_NAME);
    FILE *f = fopen(path, "wb");
    fputs("{\"scenes\":[{\"id\":\"a\",\"slot\":4}],\"default\":\"a\"}", f);
    fclose(f);
    fos_scene_store_slot_path(4, path, sizeof(path));
    f = fopen(path, "wb");
    fputs("{\"id\":\"a\"}", f);
    fclose(f);
    cJSON *tree = fos_scene_store_read_index();
    const cJSON *entry = cJSON_GetArrayItem(cJSON_GetObjectItem(tree, "scenes"), 0);
    CHECK(cJSON_GetObjectItem(entry, "bytes")->valueint == (int)strlen("{\"id\":\"a\"}"));
    cJSON_Delete(tree);
    fos_scene_store_result_t result;
    /* A put keeps the old entry's slot out of use. */
    CHECK(put_one("{\"id\":\"b\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(slot_of("b") != 4);
    CHECK(result.scene_count == 2);
}

static const char *default_id(void)
{
    static char out[FOS_SCENE_STORE_ID_LEN];
    cJSON *tree = fos_scene_store_read_index();
    const cJSON *value = cJSON_GetObjectItem(tree, "default");
    snprintf(out, sizeof(out), "%s", cJSON_IsString(value) ? value->valuestring : "");
    cJSON_Delete(tree);
    return out;
}

static bool entry_has(const char *id, const char *flag)
{
    cJSON *tree = fos_scene_store_read_index();
    const cJSON *entry = NULL;
    bool found = false;
    cJSON_ArrayForEach(entry, cJSON_GetObjectItem(tree, "scenes")) {
        if (strcmp(cJSON_GetObjectItem(entry, "id")->valuestring, id) == 0) {
            found = cJSON_IsTrue(cJSON_GetObjectItem(entry, flag));
        }
    }
    cJSON_Delete(tree);
    return found;
}

static bool entry_says(const char *id, const char *key, const char *value)
{
    cJSON *tree = fos_scene_store_read_index();
    const cJSON *entry = NULL;
    bool found = false;
    cJSON_ArrayForEach(entry, cJSON_GetObjectItem(tree, "scenes")) {
        if (strcmp(cJSON_GetObjectItem(entry, "id")->valuestring, id) == 0) {
            const cJSON *item = cJSON_GetObjectItem(entry, key);
            found = value == NULL ? item == NULL : cJSON_IsString(item) && strcmp(item->valuestring, value) == 0;
        }
    }
    cJSON_Delete(tree);
    return found;
}

static bool entry_has_key(const char *id, const char *key)
{
    cJSON *tree = fos_scene_store_read_index();
    const cJSON *entry = NULL;
    bool found = false;
    cJSON_ArrayForEach(entry, cJSON_GetObjectItem(tree, "scenes")) {
        if (strcmp(cJSON_GetObjectItem(entry, "id")->valuestring, id) == 0) {
            found = cJSON_GetObjectItem(entry, key) != NULL;
        }
    }
    cJSON_Delete(tree);
    return found;
}

/* A scene's own window size goes in its entry: a desktop opens it at that size
 * without reading the scene off flash. */
static void test_window_size_in_the_index(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    CHECK(put_one("{\"id\":\"player\",\"settings\":{\"windowSize\":\"480x480\"}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("player", "windowSize", "480x480"));
    CHECK(put_one("{\"id\":\"plain\",\"settings\":{\"windowSize\":\"\"}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("plain", "windowSize", NULL));
    CHECK(put_one("{\"id\":\"odd\",\"settings\":{\"windowSize\":480}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("odd", "windowSize", NULL));
    /* A layout has no window of its own. */
    CHECK(put_one("{\"id\":\"desk\",\"settings\":{\"isLayout\":true,\"windowSize\":\"480x480\"}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("desk", "windowSize", NULL));
}

/* Its icon too (docs/scene-icons.md): the switcher draws it and a desktop
 * lists it without reading the scene off flash. Only a value too long for an
 * icon stays out; the runtime checks the path. */
static void test_icon_in_the_index(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    CHECK(put_one("{\"id\":\"sun\",\"settings\":{\"icon\":\"M12 2L2 22h20z\"}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("sun", "icon", "M12 2L2 22h20z"));
    CHECK(put_one("{\"id\":\"blank\",\"settings\":{\"icon\":\" \\n\"}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("blank", "icon", NULL));
    CHECK(put_one("{\"id\":\"odd\",\"settings\":{\"icon\":24}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("odd", "icon", NULL));
    /* 1024 characters between a leading space and a trailing newline fit;
     * one more does not. */
    char scene[1200], icon[1100];
    size_t at = (size_t)snprintf(icon, sizeof(icon), " M0 0");
    while (at < 1 + 1024) at += (size_t)snprintf(icon + at, sizeof(icon) - at, "h1");
    snprintf(scene, sizeof(scene), "{\"id\":\"full\",\"settings\":{\"icon\":\"%s\\n\"}}", icon);
    CHECK(put_one(scene, &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_has_key("full", "icon"));
    snprintf(scene, sizeof(scene), "{\"id\":\"long\",\"settings\":{\"icon\":\"%sz\"}}", icon);
    CHECK(put_one(scene, &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("long", "icon", NULL));
    /* A layout is in no list, so it needs none. */
    CHECK(put_one("{\"id\":\"desk\",\"settings\":{\"isLayout\":true,\"icon\":\"M0 0h24v24H0z\"}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("desk", "icon", NULL));
}

/* And its category (docs/scene-icons.md "Category"), the name a desktop
 * groups its scene lists by and the frame page its layouts by: kept as it is,
 * text of 128 bytes or fewer, and listed so by the runtime. */
static void test_category_in_the_index(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    CHECK(put_one("{\"id\":\"sky\",\"settings\":{\"category\":\"Weather\"}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("sky", "category", "Weather"));
    CHECK(put_one("{\"id\":\"art\",\"settings\":{\"category\":\"Art & galleries\"}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("art", "category", "Art & galleries"));
    char scene[300], name[140];
    memset(name, 'x', 129);
    name[129] = '\0';
    snprintf(scene, sizeof(scene), "{\"id\":\"long\",\"settings\":{\"category\":\"%s\"}}", name);
    CHECK(put_one(scene, &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("long", "category", NULL));
    CHECK(put_one("{\"id\":\"odd\",\"settings\":{\"category\":7}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("odd", "category", NULL));
    CHECK(put_one("{\"id\":\"desk\",\"settings\":{\"isLayout\":true,\"category\":\"Desktop layouts\"}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("desk", "category", "Desktop layouts"));
}

/* And the file types it opens (docs/scene-guide.md "Opening files"): the
 * Files app finds the scene that opens a .pdf by them. Text as it is. */
static void test_opens_in_the_index(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    CHECK(put_one("{\"id\":\"pdf\",\"settings\":{\"opens\":\"pdf\"}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("pdf", "opens", "pdf"));
    CHECK(put_one("{\"id\":\"code\",\"settings\":{\"opens\":\"txt md json\"}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("code", "opens", "txt md json"));
    /* A list is no text: none, as a runtime reads it. */
    CHECK(put_one("{\"id\":\"list\",\"settings\":{\"opens\":[\"pdf\"]}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("list", "opens", NULL));
}

/* The index is read whole by every catalog read, and no reader takes one
 * over FOS_SCENE_STORE_MAX_BYTES: what one scene may add to it is bounded,
 * and a change that would still push it past that is refused with the set
 * as it was. Two scenes with 300 KB names used to make an index nobody
 * could read, and the frame lost every scene it had. */
static void test_the_index_stays_readable(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    CHECK(put_one("{\"id\":\"first\",\"name\":\"First\"}", &result) == FOS_SCENE_STORE_OK);

    /* A name is a title: one longer than that is not kept, the scene is. */
    size_t name_len = 300 * 1024;
    char *scene = malloc(name_len + 256);
    for (int i = 0; i < 2; i++) {
        size_t at = (size_t)sprintf(scene, "{\"id\":\"big%d\",\"name\":\"", i);
        memset(scene + at, 'n', name_len);
        strcpy(scene + at + name_len, "\",\"settings\":{\"category\":\"Photos\"}}");
        CHECK(put_one(scene, &result) == FOS_SCENE_STORE_OK);
    }
    CHECK(entry_says("big0", "name", NULL) && entry_says("big1", "name", NULL));
    CHECK(entry_says("big1", "category", "Photos") && entry_says("first", "name", "First"));
    CHECK(named_file_size("scene-index.json") > 0 && named_file_size("scene-index.json") < 4096);
    /* 256 bytes fit, one more does not. */
    char name[300];
    memset(name, 'n', 257);
    name[256] = '\0';
    sprintf(scene, "{\"id\":\"fits\",\"name\":\"%s\"}", name);
    CHECK(put_one(scene, &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("fits", "name", name));
    name[256] = 'n';
    name[257] = '\0';
    sprintf(scene, "{\"id\":\"over\",\"name\":\"%s\"}", name);
    CHECK(put_one(scene, &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("over", "name", NULL));
    /* "WxH" is a few digits. */
    memset(name, '9', 33);
    name[33] = '\0';
    sprintf(scene, "{\"id\":\"wide\",\"settings\":{\"windowSize\":\"%s\"}}", name);
    CHECK(put_one(scene, &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_says("wide", "windowSize", NULL));

    /* What is kept can still be long once written: an icon of 1024 control
     * characters is 6 KB of escapes in the index. The scene whose entry
     * would take the index past what a reader takes is refused, and the set
     * from before it is still there, every scene of it. */
    fresh_dir();
    size_t at = (size_t)sprintf(scene, "{\"id\":\"s000\",\"settings\":{\"icon\":\"");
    for (int i = 0; i < 1024; i++) at += (size_t)sprintf(scene + at, "\\u0001");
    strcpy(scene + at, "\"}}");
    int stored = 0;
    fos_scene_store_err_t err = FOS_SCENE_STORE_OK;
    for (int i = 0; i < FOS_SCENE_STORE_SCENES && err == FOS_SCENE_STORE_OK; i++) {
        char id[8];
        snprintf(id, sizeof(id), "s%03d", i);
        memcpy(scene + strlen("{\"id\":\""), id, 4);
        err = put_one(scene, &result);
        if (err == FOS_SCENE_STORE_OK) stored++;
    }
    CHECK(err == FOS_SCENE_STORE_ERR_INVALID);
    CHECK(stored > 40 && stored < FOS_SCENE_STORE_SCENES);
    CHECK(named_file_size("scene-index.json") <= FOS_SCENE_STORE_MAX_BYTES);
    entry_t *entries = calloc(FOS_SCENE_STORE_SLOTS, sizeof(*entries));
    CHECK(read_entries(entries, FOS_SCENE_STORE_SLOTS) == stored);
    free(entries);
    /* And a smaller scene still goes in. */
    CHECK(put_one("{\"id\":\"small\"}", &result) == FOS_SCENE_STORE_OK);
    free(scene);
}

/* A full set of scenes that each keep the most the index takes of one (a
 * 127-character id, a 256-byte name, a kilobyte of icon, a category and the
 * file types of 128 bytes, "WxH" of 32) is still an index every reader
 * takes: what FOS_SCENE_STORE_SCENES may be is bounded by this (some 485 KB
 * of FOS_SCENE_STORE_MAX_BYTES at 256 scenes). Only escapes go past it, and
 * those are refused (test_the_index_stays_readable). */
static void test_a_full_set_of_the_longest_entries(void)
{
    fresh_dir();
    enum { SCENE_LEN = 2048 };
    char *texts = malloc((size_t)FOS_SCENE_STORE_SCENES * SCENE_LEN);
    fos_scene_store_put_t *puts = malloc(sizeof(*puts) * FOS_SCENE_STORE_SCENES);
    char id[FOS_SCENE_STORE_ID_LEN], first[FOS_SCENE_STORE_ID_LEN], name[257], icon[1025], text[129], size[33];
    memset(name, 'n', 256);
    name[256] = '\0';
    /* An icon's path: one move and its numbers, as long as it may be. */
    memset(icon, '1', 1024);
    icon[0] = 'M';
    icon[1024] = '\0';
    memset(text, 'c', 128);
    text[128] = '\0';
    memset(size, '9', 32);
    size[32] = '\0';
    for (int i = 0; i < FOS_SCENE_STORE_SCENES; i++) {
        /* Its number, then the rest of the 127 characters an id may be. */
        memset(id, 'i', sizeof(id) - 1);
        id[sizeof(id) - 1] = '\0';
        char number[8];
        snprintf(number, sizeof(number), "%04d", i);
        memcpy(id, number, 4);
        if (i == 0) memcpy(first, id, sizeof(id));
        char *scene = texts + (size_t)i * SCENE_LEN;
        int len = snprintf(scene, SCENE_LEN,
                           "{\"id\":\"%s\",\"name\":\"%s\",\"refreshInterval\":3600,\"settings\":{\"icon\":\"%s\","
                           "\"category\":\"%s\",\"opens\":\"%s\",\"windowSize\":\"%s\"},"
                           "\"origin\":{\"storeSceneId\":\"0b1e8a52-6f0e-4a33-9f39-7a0d0b0b0a01\",\"version\":\"1000\"}}",
                           id, name, icon, text, text, size);
        CHECK(len > 0 && len < SCENE_LEN);
        puts[i] = (fos_scene_store_put_t){scene, (size_t)len};
    }
    fos_scene_store_result_t result;
    fos_scene_store_change_t all = {.puts = puts, .put_count = FOS_SCENE_STORE_SCENES, .replace_all = true};
    CHECK(fos_scene_store_apply(&all, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(result.scene_count == FOS_SCENE_STORE_SCENES);
    long index_bytes = named_file_size("scene-index.json");
    CHECK(index_bytes > 400 * 1024 && index_bytes <= FOS_SCENE_STORE_MAX_BYTES);
    printf("  a full set of the longest entries: %d scenes, %ld bytes of index (of %d)\n", FOS_SCENE_STORE_SCENES,
           index_bytes, FOS_SCENE_STORE_MAX_BYTES);
    /* Every entry kept all of it, and the index reads back whole. */
    CHECK(entry_says(first, "icon", icon) && entry_says(first, "name", name));
    CHECK(entry_says(first, "category", text) && entry_says(first, "windowSize", size));
    entry_t *entries = calloc(FOS_SCENE_STORE_SCENES + 1, sizeof(*entries));
    CHECK(read_entries(entries, FOS_SCENE_STORE_SCENES + 1) == FOS_SCENE_STORE_SCENES);
    free(entries);
    free(puts);
    free(texts);
}

/* The store scene an entry says its scene came from; NULL when it says nothing. */
static bool origin_is(const char *scene_id, const char *store, int version)
{
    cJSON *index = fos_scene_store_read_index();
    const cJSON *entry = NULL, *found = NULL;
    cJSON_ArrayForEach(entry, cJSON_GetObjectItem(index, "scenes")) {
        if (strcmp(cJSON_GetObjectItem(entry, "id")->valuestring, scene_id) == 0) found = entry;
    }
    const char *kept = cJSON_GetStringValue(cJSON_GetObjectItem(found, "store"));
    const cJSON *v = cJSON_GetObjectItem(found, "v");
    bool ok = found != NULL && (store == NULL ? kept == NULL : kept != NULL && strcmp(kept, store) == 0) &&
              (cJSON_IsNumber(v) ? v->valueint : 0) == version;
    cJSON_Delete(index);
    return ok;
}

/* Where a scene came from is in its entry (the scene store and the frame
 * page's updates ask it of every scene): no file is read for it. */
static void test_origin_in_the_index(void)
{
#define STORE_ID "0b1e8a52-6f0e-4a33-9f39-7a0d0b0b0a01"
    fresh_dir();
    fos_scene_store_result_t result;
    CHECK(put_one("{\"id\":\"a\",\"origin\":{\"href\":\"x\",\"storeSceneId\":\"" STORE_ID "\",\"version\":\"12\"}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(origin_is("a", STORE_ID, 12));
    CHECK(put_one("{\"id\":\"b\",\"origin\":{\"storeSceneId\":\"" STORE_ID "\",\"version\":3}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(origin_is("b", STORE_ID, 3));
    /* From no store, which is said too; an app's origin is not the scene's. */
    CHECK(put_one("{\"id\":\"own\",\"apps\":{\"x\":{\"origin\":{\"storeSceneId\":\"" STORE_ID "\"}}}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(origin_is("own", "", 0));
    CHECK(put_one("{\"id\":\"long\",\"origin\":{\"storeSceneId\":\"" STORE_ID "-and-more\"}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(origin_is("long", "", 0));

    /* An index from before: its entries say nothing, until they are told. */
    cJSON *index = fos_scene_store_read_index();
    double hash[2] = {0, 0};
    cJSON *entry = NULL;
    cJSON_ArrayForEach(entry, cJSON_GetObjectItem(index, "scenes")) {
        cJSON_DeleteItemFromObject(entry, "store");
        cJSON_DeleteItemFromObject(entry, "v");
        const char *id = cJSON_GetObjectItem(entry, "id")->valuestring;
        if (strcmp(id, "a") == 0) hash[0] = cJSON_GetObjectItem(entry, "hash")->valuedouble;
        if (strcmp(id, "own") == 0) hash[1] = cJSON_GetObjectItem(entry, "hash")->valuedouble;
    }
    char *text = cJSON_PrintUnformatted(index);
    cJSON_Delete(index);
    write_text("scene-index.json", text);
    cJSON_free(text);
    CHECK(origin_is("a", NULL, 0) && origin_is("own", NULL, 0));
    fos_store_origin_t rows[4];
    memset(rows, 0, sizeof(rows));
    strcpy(rows[0].id, "a");
    strcpy(rows[0].store, STORE_ID);
    rows[0].hash = hash[0];
    rows[0].v = 12;
    strcpy(rows[1].id, "own");
    rows[1].hash = hash[1];
    strcpy(rows[2].id, "b"); /* changed since it was read */
    strcpy(rows[2].store, STORE_ID);
    rows[2].hash = 1;
    strcpy(rows[3].id, "long"); /* not read */
    rows[3].hash = -1;
    CHECK(fos_scene_store_keep_origins(rows, 4) == FOS_SCENE_STORE_OK);
    CHECK(origin_is("a", STORE_ID, 12) && origin_is("own", "", 0));
    CHECK(origin_is("b", NULL, 0) && origin_is("long", NULL, 0));
    /* Told twice changes nothing, and a change of another scene keeps it. */
    rows[0].v = 13;
    CHECK(fos_scene_store_keep_origins(rows, 4) == FOS_SCENE_STORE_OK);
    CHECK(origin_is("a", STORE_ID, 12));
    CHECK(put_one("{\"id\":\"b\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(origin_is("a", STORE_ID, 12) && origin_is("b", "", 0));
#undef STORE_ID
}

static void test_layouts_and_the_default(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    /* A layout is never what a frame boots to, even first in the list. */
    CHECK(put_one("{\"id\":\"wrap\",\"settings\":{\"isLayout\":true}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_has("wrap", "isLayout"));
    CHECK(!entry_has("wrap", "desktop"));
    CHECK(put_one("{\"id\":\"desk\",\"settings\":{\"isLayout\":true,\"desktop\":true}}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_has("desk", "isLayout") && entry_has("desk", "desktop"));
    CHECK(default_id()[0] == '\0');
    CHECK(put_one("{\"id\":\"a\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(strcmp(default_id(), "a") == 0);
    /* The scene marked default wins, and keeps winning while others change. */
    CHECK(put_one("{\"id\":\"b\",\"default\":true}", &result) == FOS_SCENE_STORE_OK);
    CHECK(entry_has("b", "default") && !entry_has("a", "default"));
    CHECK(strcmp(default_id(), "b") == 0);
    CHECK(put_one("{\"id\":\"a\",\"name\":\"again\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(strcmp(default_id(), "b") == 0);
    fos_scene_store_change_t remove_b = {.remove_id = "b"};
    CHECK(fos_scene_store_apply(&remove_b, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(strcmp(default_id(), "a") == 0);
    /* Two puts of one id in one change are not one scene. */
    fos_scene_store_put_t twice[] = {{"{\"id\":\"c\"}", 10}, {"{\"id\":\"c\"}", 10}};
    fos_scene_store_change_t dup = {.puts = twice, .put_count = 2};
    CHECK(fos_scene_store_apply(&dup, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_INVALID);
    CHECK(slot_of("c") == -1);
}

static void test_replace_all(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    put_one("{\"id\":\"a\"}", &result);
    put_one("{\"id\":\"b\"}", &result);
    /* A whole set, straight from the payload's bytes: no NUL after each. */
    const char *payload = "[{\"id\":\"x\",\"name\":\"X\"},{\"id\":\"y\",\"default\":true}]";
    fos_scene_store_put_t puts[] = {{payload + 1, 21}, {payload + 23, 25}};
    char dropped[64] = "";
    fos_scene_store_change_t all = {.puts = puts, .put_count = 2, .replace_all = true, .source = "backend"};
    CHECK(fos_scene_store_apply(&all, &result, dropped_cb, dropped) == FOS_SCENE_STORE_OK);
    CHECK(strcmp(dropped, "a;b;") == 0);
    CHECK(result.scene_count == 2);
    entry_t entries[FOS_SCENE_STORE_SLOTS];
    CHECK(read_entries(entries, FOS_SCENE_STORE_SLOTS) == 2);
    CHECK(strcmp(entries[0].id, "x") == 0 && strcmp(entries[1].id, "y") == 0);
    CHECK(entries[0].bytes == 21);
    CHECK(strcmp(default_id(), "y") == 0);
    size_t len = 0;
    char *body = fos_scene_store_read_scene("x", &len);
    CHECK(body != NULL && strcmp(body, "{\"id\":\"x\",\"name\":\"X\"}") == 0);
    free(body);
    fos_scene_store_sweep();
    int files = 0;
    for (int slot = 0; slot < FOS_SCENE_STORE_SLOTS; slot++) files += slot_file_size(slot) > 0;
    CHECK(files == 2);
}

/* Whether a hook was called with the file being written open: one file in
 * the directory empty, the one "wb" just truncated or made. */
static int s_rooms = 0;
static int s_rooms_open = 0;
static void room_with_the_file_open(size_t bytes)
{
    (void)bytes;
    s_rooms++;
    DIR *d = opendir(s_dir);
    struct dirent *item;
    bool empty = false;
    while (d != NULL && (item = readdir(d)) != NULL) {
        if (item->d_name[0] == '.') continue;
        char path[sizeof(s_dir) + 1 + sizeof(item->d_name)];
        snprintf(path, sizeof(path), "%s/%s", s_dir, item->d_name);
        struct stat st;
        if (stat(path, &st) == 0 && st.st_size == 0) empty = true;
    }
    if (d != NULL) closedir(d);
    if (empty) s_rooms_open++;
}

static void test_room_is_asked_with_the_file_open(void)
{
    /* The index written again lets its old bytes go when it is opened, and on
     * a full /state that is the room there is for it (test_fos_spiffs_gc.c
     * "a file written again has its own room"): room is asked after. */
    fresh_dir();
    fos_scene_store_result_t result;
    CHECK(put_one("{\"id\":\"first\"}", &result) == FOS_SCENE_STORE_OK);
    fos_scene_store_hooks_t hooks = {.make_room = room_with_the_file_open};
    fos_scene_store_set_hooks(&hooks);
    s_rooms = s_rooms_open = 0;
    CHECK(put_one("{\"id\":\"second\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(s_rooms == 3); /* the slot, the index's copy, the index */
    CHECK(s_rooms_open == s_rooms);
    fos_scene_store_hooks_t none = {0};
    fos_scene_store_set_hooks(&none);
}

/* Every file in the directory, in bytes: what /state holds. */
static long dir_bytes(void)
{
    long total = 0;
    DIR *d = opendir(s_dir);
    struct dirent *item;
    while (d != NULL && (item = readdir(d)) != NULL) {
        if (item->d_name[0] == '.') continue;
        char path[sizeof(s_dir) + 1 + sizeof(item->d_name)];
        snprintf(path, sizeof(path), "%s/%s", s_dir, item->d_name);
        struct stat st;
        if (stat(path, &st) == 0) total += (long)st.st_size;
    }
    if (d != NULL) closedir(d);
    return total;
}

/* A partition of s_capacity bytes: what the store's files hold, the one
 * just opened at nothing, and the write asked for. */
static long s_capacity = 0;

static bool partition_full(size_t bytes)
{
    return dir_bytes() + (long)bytes > s_capacity;
}

static void test_a_full_store_still_removes_a_big_scene(void)
{
    /* On a /state too full for the index's two copies, a removal empties the
     * scene that goes first and writes the index again: that scene's file is
     * the room there is (a SenseCAP Indicator 88 % full refused every
     * scene-delete, 2026-12-19). One too small to give that room is refused
     * as before, its file whole. */
    fresh_dir();
    fos_scene_store_result_t result;
    char big[24 * 1024];
    int at = snprintf(big, sizeof(big), "{\"id\":\"big\",\"pad\":\"");
    memset(big + at, 'x', sizeof(big) - at - 3);
    memcpy(big + sizeof(big) - 3, "\"}", 3);
    CHECK(put_one("{\"id\":\"a\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(put_one(big, &result) == FOS_SCENE_STORE_OK);
    CHECK(put_one("{\"id\":\"b\",\"name\":\"Bee\"}", &result) == FOS_SCENE_STORE_OK);
    int big_slot = slot_of("big");
    int a_slot = slot_of("a");
    long a_bytes = slot_file_size(a_slot);
    /* Full: not even the index's copy fits once it is opened again. */
    s_capacity = dir_bytes() - named_file_size(FOS_SCENE_STORE_INDEX_TMP_NAME);
    fos_scene_store_hooks_t hooks = {.no_room = partition_full};
    fos_scene_store_set_hooks(&hooks);

    fos_scene_store_change_t remove_a = {.remove_id = "a"};
    CHECK(fos_scene_store_apply(&remove_a, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_NO_SPACE);
    CHECK(slot_of("a") == a_slot);
    CHECK(slot_file_size(a_slot) == a_bytes);

    fos_scene_store_change_t remove_big = {.remove_id = "big"};
    CHECK(fos_scene_store_apply(&remove_big, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(result.scene_count == 2);
    CHECK(slot_of("big") < 0);
    CHECK(slot_file_size(big_slot) <= 0);
    CHECK(fos_scene_store_slots_has(&result.freed, big_slot));
    size_t len = 0;
    char *a = fos_scene_store_read_scene("a", &len);
    CHECK(a != NULL && strstr(a, "\"a\"") != NULL);
    free(a);
    char *b = fos_scene_store_read_scene("b", &len);
    CHECK(b != NULL && strstr(b, "Bee") != NULL);
    free(b);
    /* With that room, the small one goes the usual way. */
    CHECK(fos_scene_store_apply(&remove_a, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(slot_of("a") < 0);
    fos_scene_store_hooks_t none = {0};
    fos_scene_store_set_hooks(&none);
}

static int s_paced = 0;
static void count_pace(void) { s_paced++; }

static void test_every_2_kb_written_is_paced(void)
{
    /* fos_scenes.c's hook waits out renders and taps there (a flash write
     * stalls both cores): every write of the store goes through it, a slot,
     * the index and a whole file alike. */
    fresh_dir();
    fos_scene_store_hooks_t hooks = {.pace = count_pace};
    fos_scene_store_set_hooks(&hooks);
    static char big[5000];
    memset(big, 'x', sizeof(big));
    char path[160], tmp[160];
    snprintf(path, sizeof(path), "%s/big.json", s_dir);
    snprintf(tmp, sizeof(tmp), "%s/big.tmp", s_dir);
    s_paced = 0;
    CHECK(fos_scene_store_write_file(path, tmp, big, sizeof(big)) == FOS_SCENE_STORE_OK);
    CHECK(s_paced == 3); /* 2048 + 2048 + 904 */
    s_paced = 0;
    fos_scene_store_result_t result;
    CHECK(put_one("{\"id\":\"paced\"}", &result) == FOS_SCENE_STORE_OK);
    CHECK(s_paced >= 2); /* the slot, then the index */
    fos_scene_store_hooks_t none = {0};
    fos_scene_store_set_hooks(&none);
    s_paced = 0;
    CHECK(fos_scene_store_write_file(path, tmp, big, sizeof(big)) == FOS_SCENE_STORE_OK);
    CHECK(s_paced == 0);
}

static void test_a_set_file_from_its_scenes(void)
{
    /* A backend set read in pieces (fos_scene_pieces.h) is written as the
     * combined file it would have been, without a block of its size. */
    fresh_dir();
    char path[160], tmp[160];
    snprintf(path, sizeof(path), "%s/scenes.json", s_dir);
    snprintf(tmp, sizeof(tmp), "%s/scenes.tmp", s_dir);
    fos_scene_store_put_t scenes[] = {{"{\"id\":\"a\"}", 10}, {"{\"id\":\"b\"}", 10}};
    const char *want[] = {"[]", "[{\"id\":\"a\"}]", "[{\"id\":\"a\"},{\"id\":\"b\"}]"};
    for (int count = 0; count <= 2; count++) {
        CHECK(fos_scene_store_write_set(path, tmp, scenes, count) == FOS_SCENE_STORE_OK);
        size_t len = 0;
        char *text = fos_scene_store_read_file(path, &len);
        CHECK(text != NULL && len == strlen(want[count]) && strcmp(text, want[count]) == 0);
        free(text);
    }
}

/* The most /state held, a write's bytes counted before it starts (the store
 * asks make_room for them first). */
static long s_peak = 0;
static int s_writes = 0;
static int s_between = 0;
static void count_between(void) { s_between++; }
static void track_room(size_t bytes)
{
    s_writes++;
    long now = dir_bytes() + (long)bytes;
    if (now > s_peak) s_peak = now;
}

static char *scene_text(const char *id, char fill, size_t size)
{
    char *text = malloc(size + 1);
    int head = snprintf(text, size + 1, "{\"id\":\"%s\",\"pad\":\"", id);
    memset(text + head, fill, size - (size_t)head - 2);
    memcpy(text + size - 2, "\"}", 3);
    return text;
}

static void test_a_whole_set_one_scene_at_a_time(void)
{
    fresh_dir();
    fos_scene_store_set_result_t set;
    fos_scene_store_put_t one = {"{\"id\":\"a\"}", 10};
    /* No index: the caller stores a first set another way. */
    CHECK(fos_scene_store_apply_set(&one, 1, "cloud", &set, NULL, NULL) == FOS_SCENE_STORE_ERR_NOT_FOUND);
    CHECK(dir_bytes() == 0);

    /* Five scenes of 3 KB on flash. */
    enum { SIZE = 3000 };
    char *v1[5], *v2[5];
    const char *names[5] = {"a", "b", "c", "d", "e"};
    fos_scene_store_put_t puts[5];
    for (int i = 0; i < 5; i++) {
        v1[i] = scene_text(names[i], 'x', SIZE);
        v2[i] = scene_text(names[i], 'y', SIZE);
        puts[i] = (fos_scene_store_put_t){v1[i], SIZE};
    }
    fos_scene_store_result_t result;
    fos_scene_store_change_t all = {.puts = puts, .put_count = 5, .replace_all = true, .source = "cloud"};
    CHECK(fos_scene_store_apply(&all, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    fos_scene_store_sweep();

    /* The same set again: nothing is written, not even the index. */
    fos_scene_store_hooks_t hooks = {.make_room = track_room, .between = count_between};
    fos_scene_store_set_hooks(&hooks);
    s_writes = 0;
    s_between = 0;
    CHECK(fos_scene_store_apply_set(puts, 5, "cloud", &set, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(set.written == 0 && set.kept == 5 && set.dropped == 0 && set.scene_count == 5);
    CHECK(s_writes == 0 && s_between == 0);

    /* Every scene new: /state never holds more than the set and one scene
     * (and the index twice); a whole set beside the old one was twice that. */
    for (int i = 0; i < 5; i++) puts[i].json = v2[i];
    long before = dir_bytes();
    s_peak = 0;
    CHECK(fos_scene_store_apply_set(puts, 5, "cloud", &set, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(set.written == 5 && set.kept == 0 && set.written_bytes == 5 * SIZE);
    /* The caller's moment after each committed scene and after the file it
     * replaced is emptied: its lock goes there. */
    CHECK(s_between == 10);
    printf("  a whole set one scene at a time: peak %ld bytes over a %ld-byte store\n", s_peak, before);
    CHECK(s_peak <= before + SIZE + 1024);
    size_t len = 0;
    char *body = fos_scene_store_read_scene("c", &len);
    CHECK(body != NULL && len == SIZE && body[SIZE - 3] == 'y');
    free(body);

    /* One changed, one new, one dropped, in a new order: only two written. */
    char *v3 = scene_text("b", 'z', SIZE);
    char *f = scene_text("f", 'f', 200);
    fos_scene_store_put_t mixed[5] = {{f, 200}, {v2[0], SIZE}, {v3, SIZE}, {v2[3], SIZE}, {v2[4], SIZE}};
    char dropped[64] = "";
    CHECK(fos_scene_store_apply_set(mixed, 5, "backend", &set, dropped_cb, dropped) == FOS_SCENE_STORE_OK);
    CHECK(set.written == 2 && set.kept == 3 && set.dropped == 1);
    CHECK(strcmp(dropped, "c;") == 0);
    entry_t entries[FOS_SCENE_STORE_SLOTS];
    CHECK(read_entries(entries, FOS_SCENE_STORE_SLOTS) == 5);
    CHECK(strcmp(entries[0].id, "f") == 0 && strcmp(entries[1].id, "a") == 0 && strcmp(entries[2].id, "b") == 0 &&
          strcmp(entries[3].id, "d") == 0 && strcmp(entries[4].id, "e") == 0);
    cJSON *index = fos_scene_store_read_index();
    CHECK(strcmp(cJSON_GetObjectItem(index, "source")->valuestring, "backend") == 0);
    cJSON_Delete(index);
    body = fos_scene_store_read_scene("b", &len);
    CHECK(body != NULL && body[SIZE - 3] == 'z');
    free(body);
    /* What the old b and the dropped c held is emptied, not left beside them. */
    int full = 0;
    for (int slot = 0; slot < FOS_SCENE_STORE_SLOTS; slot++) full += slot_file_size(slot) > 0;
    CHECK(full == 5);

    /* A set with none of the scenes stored: the new one first, then the old
     * ones go (a frame keeps a scene throughout). */
    fos_scene_store_put_t fresh_set[2] = {{"{\"id\":\"p\"}", 10}, {"{\"id\":\"q\"}", 10}};
    dropped[0] = '\0';
    CHECK(fos_scene_store_apply_set(fresh_set, 2, NULL, &set, dropped_cb, dropped) == FOS_SCENE_STORE_OK);
    CHECK(set.written == 2 && set.dropped == 5);
    CHECK(strcmp(dropped, "f;a;b;d;e;") == 0);
    CHECK(read_entries(entries, FOS_SCENE_STORE_SLOTS) == 2);
    CHECK(strcmp(entries[0].id, "p") == 0 && strcmp(entries[1].id, "q") == 0);

    /* A set that is not whole is refused before anything is written. */
    fos_scene_store_put_t twice[2] = {{"{\"id\":\"p\",\"v\":2}", 16}, {"{\"id\":\"p\"}", 10}};
    s_writes = 0;
    CHECK(fos_scene_store_apply_set(twice, 2, NULL, &set, NULL, NULL) == FOS_SCENE_STORE_ERR_INVALID);
    fos_scene_store_put_t broken = {"{\"id\":\"p\"", 9};
    CHECK(fos_scene_store_apply_set(&broken, 1, NULL, &set, NULL, NULL) == FOS_SCENE_STORE_ERR_INVALID);
    CHECK(s_writes == 0);

    /* An index from before the hash: every scene is written once, then kept. */
    write_text("scene-index.json", "{\"scenes\":[{\"id\":\"p\",\"slot\":0,\"bytes\":10}]}");
    write_text("scene-0.json", "{\"id\":\"p\"}");
    fos_scene_store_forget();
    fos_scene_store_put_t p = {"{\"id\":\"p\"}", 10};
    CHECK(fos_scene_store_apply_set(&p, 1, NULL, &set, NULL, NULL) == FOS_SCENE_STORE_OK && set.written == 1);
    CHECK(fos_scene_store_apply_set(&p, 1, NULL, &set, NULL, NULL) == FOS_SCENE_STORE_OK && set.written == 0);
    /* A scene pointed back at an older file loses its hash: written again. */
    int slot = slot_of("p");
    CHECK(fos_scene_store_repoint("p", slot) == FOS_SCENE_STORE_OK);
    CHECK(fos_scene_store_apply_set(&p, 1, NULL, &set, NULL, NULL) == FOS_SCENE_STORE_OK && set.written == 1);

    fos_scene_store_hooks_t none = {0};
    fos_scene_store_set_hooks(&none);
    for (int i = 0; i < 5; i++) {
        free(v1[i]);
        free(v2[i]);
    }
    free(v3);
    free(f);
}

static bool s_room = true;
static size_t s_room_asked = 0;
static bool has_room(size_t bytes)
{
    s_room_asked = bytes;
    return s_room;
}

/* With room for it, a whole set is one change: every changed scene written,
 * the index once. */
static void test_a_whole_set_at_once_where_there_is_room(void)
{
    fresh_dir();
    enum { SIZE = 3000, N = 6 };
    char *v1[N], *v2[N], *v3[N];
    const char *names[N] = {"a", "b", "c", "d", "e", "f"};
    fos_scene_store_put_t puts[N];
    for (int i = 0; i < N; i++) {
        v1[i] = scene_text(names[i], 'x', SIZE);
        v2[i] = scene_text(names[i], 'y', SIZE);
        v3[i] = scene_text(names[i], 'z', SIZE);
        puts[i] = (fos_scene_store_put_t){v1[i], SIZE};
    }
    fos_scene_store_result_t result;
    fos_scene_store_change_t all = {.puts = puts, .put_count = N, .replace_all = true, .source = "backend"};
    CHECK(fos_scene_store_apply(&all, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    fos_scene_store_sweep();

    fos_scene_store_hooks_t hooks = {.make_room = track_room, .between = count_between, .has_room = has_room};
    fos_scene_store_set_hooks(&hooks);
    fos_scene_store_set_result_t set;

    /* Four of six changed, one dropped, a new order: one step. */
    fos_scene_store_put_t next[5] = {{v2[4], SIZE}, {v2[0], SIZE}, {v1[1], SIZE}, {v2[2], SIZE}, {v2[3], SIZE}};
    char dropped[64] = "";
    s_room = true;
    s_between = 0;
    s_writes = 0;
    CHECK(fos_scene_store_apply_set(next, 5, "cloud", &set, dropped_cb, dropped) == FOS_SCENE_STORE_OK);
    CHECK(set.at_once && set.written == 4 && set.kept == 1 && set.dropped == 1 && set.scene_count == 5);
    CHECK(set.written_bytes == 4 * SIZE);
    /* Four scene files, then the index and its copy: six files written. A
     * step a scene writes the index twice for each. */
    CHECK(s_writes == 6);
    /* The caller's moment after each piece written, after the change and
     * after each of the five files it emptied (four replaced, one dropped):
     * its lock is never held across the set. */
    CHECK(s_between == 10);
    /* Asked for the changed scenes and the index twice, not the whole set. */
    CHECK(s_room_asked >= 4 * SIZE && s_room_asked < 4 * SIZE + 5 * 4096);
    CHECK(strcmp(dropped, "f;") == 0);
    entry_t entries[FOS_SCENE_STORE_SLOTS];
    CHECK(read_entries(entries, FOS_SCENE_STORE_SLOTS) == 5);
    CHECK(strcmp(entries[0].id, "e") == 0 && strcmp(entries[1].id, "a") == 0 && strcmp(entries[2].id, "b") == 0 &&
          strcmp(entries[3].id, "c") == 0 && strcmp(entries[4].id, "d") == 0);
    cJSON *index = fos_scene_store_read_index();
    CHECK(strcmp(cJSON_GetObjectItem(index, "source")->valuestring, "cloud") == 0);
    cJSON_Delete(index);
    size_t len = 0;
    char *body = fos_scene_store_read_scene("c", &len);
    CHECK(body != NULL && len == SIZE && body[SIZE - 3] == 'y');
    free(body);
    body = fos_scene_store_read_scene("b", &len);
    CHECK(body != NULL && body[SIZE - 3] == 'x');
    free(body);
    /* The files the old scenes had are emptied, as the long way leaves them. */
    int full = 0;
    for (int slot = 0; slot < FOS_SCENE_STORE_SLOTS; slot++) full += slot_file_size(slot) > 0;
    CHECK(full == 5);

    /* Without the room, one scene at a time as before. */
    for (int i = 0; i < 5; i++) next[i].json = v3[i];
    s_room = false;
    s_between = 0;
    s_writes = 0;
    CHECK(fos_scene_store_apply_set(next, 5, "cloud", &set, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(!set.at_once && set.written == 5 && set.dropped == 0);
    CHECK(s_between >= 5 && s_writes >= 15);
    CHECK(read_entries(entries, FOS_SCENE_STORE_SLOTS) == 5);
    CHECK(strcmp(entries[0].id, "a") == 0 && strcmp(entries[4].id, "e") == 0);

    /* One changed scene is one step either way: nothing to ask. */
    next[2].json = v1[2];
    s_room = true;
    s_room_asked = 0;
    CHECK(fos_scene_store_apply_set(next, 5, "cloud", &set, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(!set.at_once && set.written == 1 && s_room_asked == 0);

    /* Room but no slots for all of them at once: the long way, which gives
     * each replaced file back before the next. */
    fresh_dir();
    enum { MANY = FOS_SCENE_STORE_SLOTS / 3 + 1 }; /* three times that is more slots than there are */
    static char small[3][MANY][32];
    fos_scene_store_put_t lots[MANY];
    for (int v = 0; v < 3; v++) {
        for (int i = 0; i < MANY; i++) snprintf(small[v][i], sizeof(small[v][i]), "{\"id\":\"s%d\",\"v\":%d}", i, v);
    }
    for (int i = 0; i < MANY; i++) lots[i] = (fos_scene_store_put_t){small[0][i], strlen(small[0][i])};
    fos_scene_store_change_t first = {.puts = lots, .put_count = MANY, .replace_all = true};
    CHECK(fos_scene_store_apply(&first, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    /* Each replaced once, no sweep: twice MANY slots hold a file. */
    for (int i = 0; i < MANY; i++) {
        fos_scene_store_put_t put = {small[1][i], strlen(small[1][i])};
        fos_scene_store_change_t one = {.puts = &put, .put_count = 1};
        CHECK(fos_scene_store_apply(&one, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    }
    for (int i = 0; i < MANY; i++) lots[i] = (fos_scene_store_put_t){small[2][i], strlen(small[2][i])};
    CHECK(fos_scene_store_apply_set(lots, MANY, NULL, &set, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(!set.at_once && set.written == MANY);
    body = fos_scene_store_read_scene("s99", &len);
    CHECK(body != NULL && strcmp(body, small[2][99]) == 0);
    free(body);
    /* Swept, the same change fits at once. */
    fos_scene_store_sweep();
    for (int i = 0; i < MANY; i++) lots[i] = (fos_scene_store_put_t){small[0][i], strlen(small[0][i])};
    CHECK(fos_scene_store_apply_set(lots, MANY, NULL, &set, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(set.at_once && set.written == MANY);

    fos_scene_store_hooks_t none = {0};
    fos_scene_store_set_hooks(&none);
    for (int i = 0; i < N; i++) {
        free(v1[i]);
        free(v2[i]);
        free(v3[i]);
    }
}

/* One scene staged, its bytes `piece` at a time. */
static fos_scene_store_err_t stage_scene(unsigned int id, const char *text, size_t piece, bool *kept)
{
    fos_scene_store_err_t err = fos_scene_store_stage_begin(id);
    size_t len = strlen(text);
    for (size_t at = 0; err == FOS_SCENE_STORE_OK && at < len; at += piece) {
        err = fos_scene_store_stage_write(id, text + at, len - at < piece ? len - at : piece);
    }
    if (err == FOS_SCENE_STORE_OK) err = fos_scene_store_stage_end(id, kept);
    return err;
}

/* Scenes added as a set is written (fos_scene_store_add_set, the usb_api
 * `scenes-deflated put`): the index once where there is room, the scenes it
 * does not name kept in their places, nothing dropped. */
static void test_scenes_added_as_a_set(void)
{
    fresh_dir();
    enum { SIZE = 3000 };
    char *a1 = scene_text("a", 'x', SIZE), *b1 = scene_text("b", 'x', SIZE), *c1 = scene_text("c", 'x', SIZE);
    char *b2 = scene_text("b", 'y', SIZE), *b3 = scene_text("b", 'z', SIZE);
    char *d1 = scene_text("d", 'x', SIZE), *e1 = scene_text("e", 'x', SIZE), *f1 = scene_text("f", 'x', SIZE);
    fos_scene_store_set_result_t set;
    fos_scene_store_put_t first = {a1, SIZE};
    /* No index yet: nothing written, the caller makes the first change. */
    CHECK(fos_scene_store_add_set(&first, 1, NULL, &set) == FOS_SCENE_STORE_ERR_NOT_FOUND);
    CHECK(read_entries(NULL, 0) == -1);

    fos_scene_store_put_t three[3] = {{a1, SIZE}, {b1, SIZE}, {c1, SIZE}};
    fos_scene_store_result_t result;
    fos_scene_store_change_t all = {.puts = three, .put_count = 3, .replace_all = true, .source = "local"};
    CHECK(fos_scene_store_apply(&all, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    fos_scene_store_sweep();

    fos_scene_store_hooks_t hooks = {.make_room = track_room, .between = count_between, .has_room = has_room};
    fos_scene_store_set_hooks(&hooks);

    /* b replaced where it was, d and e after the others, a and c untouched. */
    fos_scene_store_put_t add[3] = {{d1, SIZE}, {b2, SIZE}, {e1, SIZE}};
    s_room = true;
    s_between = 0;
    s_writes = 0;
    CHECK(fos_scene_store_add_set(add, 3, NULL, &set) == FOS_SCENE_STORE_OK);
    CHECK(set.at_once && set.written == 3 && set.kept == 0 && set.dropped == 0 && set.scene_count == 5);
    /* Three scene files, then the index and its copy: once, not once a scene. */
    CHECK(s_writes == 5);
    /* The lock let go after each piece, the change, and the file b left. */
    CHECK(s_between == 5);
    entry_t entries[FOS_SCENE_STORE_SLOTS];
    CHECK(read_entries(entries, FOS_SCENE_STORE_SLOTS) == 5);
    CHECK(strcmp(entries[0].id, "a") == 0 && strcmp(entries[1].id, "b") == 0 && strcmp(entries[2].id, "c") == 0 &&
          strcmp(entries[3].id, "d") == 0 && strcmp(entries[4].id, "e") == 0);
    cJSON *index = fos_scene_store_read_index();
    CHECK(strcmp(cJSON_GetObjectItem(index, "source")->valuestring, "local") == 0);
    cJSON_Delete(index);
    size_t len = 0;
    char *body = fos_scene_store_read_scene("b", &len);
    CHECK(body != NULL && len == SIZE && body[SIZE - 3] == 'y');
    free(body);

    /* The same scenes again: stored already, no scene written; a new source
     * is the index alone. */
    s_writes = 0;
    CHECK(fos_scene_store_add_set(add, 3, "cloud", &set) == FOS_SCENE_STORE_OK);
    CHECK(set.written == 0 && set.kept == 3 && set.scene_count == 5);
    CHECK(s_writes == 2);
    s_writes = 0;
    CHECK(fos_scene_store_add_set(add, 3, "cloud", &set) == FOS_SCENE_STORE_OK && s_writes == 0);

    /* Without the room: a scene at a time, to the same set. */
    fos_scene_store_put_t more[2] = {{b3, SIZE}, {f1, SIZE}};
    s_room = false;
    CHECK(fos_scene_store_add_set(more, 2, NULL, &set) == FOS_SCENE_STORE_OK);
    CHECK(!set.at_once && set.written == 2 && set.scene_count == 6);
    CHECK(read_entries(entries, FOS_SCENE_STORE_SLOTS) == 6);
    CHECK(strcmp(entries[1].id, "b") == 0 && strcmp(entries[5].id, "f") == 0);
    body = fos_scene_store_read_scene("b", &len);
    CHECK(body != NULL && body[SIZE - 3] == 'z');
    free(body);

    /* A scene twice, or more scenes than the store holds: refused whole. */
    fos_scene_store_put_t twice[2] = {{d1, SIZE}, {d1, SIZE}};
    CHECK(fos_scene_store_add_set(twice, 2, NULL, &set) == FOS_SCENE_STORE_ERR_INVALID);
    enum { MANY = FOS_SCENE_STORE_SCENES - 3 };
    static char small[MANY][32];
    fos_scene_store_put_t lots[MANY];
    for (int i = 0; i < MANY; i++) {
        snprintf(small[i], sizeof(small[i]), "{\"id\":\"n%d\"}", i);
        lots[i] = (fos_scene_store_put_t){small[i], strlen(small[i])};
    }
    s_room = true;
    s_writes = 0;
    CHECK(fos_scene_store_add_set(lots, MANY, NULL, &set) == FOS_SCENE_STORE_ERR_NO_SLOTS && s_writes == 0);
    CHECK(read_entries(entries, FOS_SCENE_STORE_SLOTS) == 6);

    fos_scene_store_hooks_t none = {0};
    fos_scene_store_set_hooks(&none);
    free(a1);
    free(b1);
    free(c1);
    free(b2);
    free(b3);
    free(d1);
    free(e1);
    free(f1);
}

/* A change made before the store first lists its directory (no sweep yet: a
 * board waiting in the Wi-Fi portal renders nothing, and the boot's sweep
 * waits for a render) keeps the slots it emptied as spares through that
 * listing. Here every other slot holds a file from an earlier boot that no
 * index names, so a whole set's drop is the only room the scenes after it
 * have: forgotten, "no free scene slot" after 54 of 105 on the reTerminal
 * Sticky (2026-11-26). */
static void test_spares_kept_through_the_first_listing(void)
{
    fresh_dir();
    enum { N = 105, KEEP = 7, LEFT = FOS_SCENE_STORE_SLOTS - N };
    static char text[N][32];
    fos_scene_store_put_t all[N];
    for (int i = 0; i < N; i++) {
        snprintf(text[i], sizeof(text[i]), "{\"id\":\"s%d\"}", i);
        all[i] = (fos_scene_store_put_t){text[i], strlen(text[i])};
    }
    fos_scene_store_result_t result;
    fos_scene_store_change_t first = {.puts = all, .put_count = N, .replace_all = true};
    CHECK(fos_scene_store_apply(&first, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    for (int i = 0; i < LEFT; i++) {
        char path[160];
        fos_scene_store_slot_path(FOS_SCENE_STORE_SLOTS - 1 - i, path, sizeof(path));
        FILE *f = fopen(path, "wb");
        fclose(f);
    }
    fos_scene_store_forget(); /* the next boot: nothing known */

    fos_scene_store_hooks_t hooks = {.has_room = has_room};
    fos_scene_store_set_hooks(&hooks);
    s_room = true;
    fos_scene_store_set_result_t set;
    CHECK(fos_scene_store_apply_set(all, KEEP, NULL, &set, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(set.dropped == N - KEEP);
    CHECK(fos_scene_store_add_set(all + KEEP, N - KEEP, NULL, &set) == FOS_SCENE_STORE_OK);
    CHECK(set.written == N - KEEP && set.scene_count == N);
    CHECK(read_entries(NULL, 0) == 0); /* an index there */
    entry_t entries[FOS_SCENE_STORE_SLOTS];
    CHECK(read_entries(entries, FOS_SCENE_STORE_SLOTS) == N);

    fos_scene_store_hooks_t none = {0};
    fos_scene_store_set_hooks(&none);
}

/* The index entry of `scene_id` as text, its slot aside. */
static char *entry_text(const char *scene_id)
{
    cJSON *index = fos_scene_store_read_index();
    char *text = NULL;
    cJSON *entry = NULL;
    cJSON_ArrayForEach(entry, cJSON_GetObjectItem(index, "scenes")) {
        if (strcmp(cJSON_GetObjectItem(entry, "id")->valuestring, scene_id) != 0) continue;
        cJSON_DeleteItemFromObject(entry, "slot");
        text = cJSON_PrintUnformatted(entry);
    }
    cJSON_Delete(index);
    return text;
}

/* A set written as it arrives: straight to slot files, then one change. */
static void test_a_set_staged_as_it_arrives(void)
{
    fresh_dir();
    fos_scene_store_result_t result;
    const char *clock = "{\"apps\":{\"a\":{\"name\":\"not it\",\"sources\":{\"app.ts\":\"{}}\"}}},\"default\":true,"
                        "\"id\":\"clock\",\"name\":\"Cl\\u00f6ck\",\"nodes\":[{\"id\":\"n\"}],"
                        "\"origin\":{\"storeSceneId\":\"u-1\",\"version\":\"7\",\"sceneId\":\"clock\"},"
                        "\"settings\":{\"category\":\"Real time\",\"icon\":\"M1 2Z\",\"opens\":\"txt\",\"windowSize\":\"800x600\"}}";
    const char *desk = "{\"id\":\"desk\",\"name\":\"Desk\",\"settings\":{\"desktop\":true,\"isLayout\":true}}";
    const char *photo = "{\"id\":\"photo\",\"name\":\"Photo\",\"refreshInterval\":300}";

    /* What the index keeps of each, as a put of the whole text makes it. */
    fos_scene_store_put_t whole[3] = {{clock, strlen(clock)}, {desk, strlen(desk)}, {photo, strlen(photo)}};
    fos_scene_store_change_t all = {.puts = whole, .put_count = 3, .replace_all = true, .source = "backend"};
    CHECK(fos_scene_store_apply(&all, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    char *want[3] = {entry_text("clock"), entry_text("desk"), entry_text("photo")};
    cJSON *index = fos_scene_store_read_index();
    char *want_default = cJSON_PrintUnformatted(cJSON_GetObjectItem(index, "default"));
    cJSON_Delete(index);

    /* No store yet: the staged set is the first, at every read size. */
    size_t pieces[] = {1, 7, 4096};
    for (size_t p = 0; p < sizeof(pieces) / sizeof(pieces[0]); p++) {
        fresh_dir();
        unsigned int id = fos_scene_store_stage_open();
        CHECK(id != 0);
        bool kept = true;
        CHECK(stage_scene(id, clock, pieces[p], &kept) == FOS_SCENE_STORE_OK && !kept);
        CHECK(stage_scene(id, desk, pieces[p], &kept) == FOS_SCENE_STORE_OK && !kept);
        CHECK(stage_scene(id, photo, pieces[p], &kept) == FOS_SCENE_STORE_OK && !kept);
        int written = 0, stored = 0;
        size_t bytes = 0;
        fos_scene_store_stage_counts(id, &written, &stored, &bytes);
        CHECK(written == 3 && stored == 0 && bytes == strlen(clock) + strlen(desk) + strlen(photo));
        /* Nothing the index names yet: there is none. */
        CHECK(fos_scene_store_read_index() == NULL);
        fos_scene_store_change_t commit = {.staged = id, .source = "backend"};
        CHECK(fos_scene_store_apply(&commit, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
        CHECK(result.scene_count == 3 && strcmp(result.first_put_id, "clock") == 0 && result.put_bytes == bytes);
        entry_t entries[8];
        CHECK(read_entries(entries, 8) == 3);
        CHECK(strcmp(entries[0].id, "clock") == 0 && strcmp(entries[1].id, "desk") == 0 &&
              strcmp(entries[2].id, "photo") == 0);
        const char *ids[3] = {"clock", "desk", "photo"};
        for (int i = 0; i < 3; i++) {
            char *got = entry_text(ids[i]);
            CHECK(got != NULL && strcmp(got, want[i]) == 0);
            if (got != NULL && strcmp(got, want[i]) != 0) printf("  staged %s\n  whole  %s\n", got, want[i]);
            cJSON_free(got);
            size_t len = 0;
            char *body = fos_scene_store_read_scene(ids[i], &len);
            CHECK(body != NULL && len == whole[i].len && memcmp(body, whole[i].json, len) == 0);
            free(body);
        }
        index = fos_scene_store_read_index();
        char *got_default = cJSON_PrintUnformatted(cJSON_GetObjectItem(index, "default"));
        CHECK(strcmp(got_default, want_default) == 0);
        CHECK(strcmp(cJSON_GetObjectItem(index, "source")->valuestring, "backend") == 0);
        cJSON_free(got_default);
        cJSON_Delete(index);
        /* The id is spent: a second commit of it changes nothing. */
        CHECK(fos_scene_store_apply(&commit, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_INVALID);
        CHECK(read_entries(entries, 8) == 3);
    }

    /* Against the set stored: a scene that is there byte for byte is kept in
     * its file, a changed one and a new one are written, the rest go. */
    fos_scene_store_sweep();
    int clock_slot = slot_of("clock");
    const char *photo2 = "{\"id\":\"photo\",\"name\":\"Photo\",\"refreshInterval\":600}";
    const char *fresh = "{\"id\":\"new\"}";
    unsigned int id = fos_scene_store_stage_open();
    bool kept = false;
    CHECK(stage_scene(id, fresh, 5, &kept) == FOS_SCENE_STORE_OK && !kept);
    CHECK(stage_scene(id, clock, 5, &kept) == FOS_SCENE_STORE_OK && kept);
    CHECK(stage_scene(id, photo2, 5, &kept) == FOS_SCENE_STORE_OK && !kept);
    int written = 0, stored = 0;
    fos_scene_store_stage_counts(id, &written, &stored, NULL);
    CHECK(written == 2 && stored == 1);
    /* Until the commit the set is as it was, and a sweep leaves the staged
     * files alone. */
    fos_scene_store_sweep();
    entry_t entries[8];
    CHECK(read_entries(entries, 8) == 3 && slot_of("photo") >= 0);
    size_t len = 0;
    char *body = fos_scene_store_read_scene("photo", &len);
    CHECK(body != NULL && strcmp(body, photo) == 0);
    free(body);
    /* Another change in between takes none of the staged files. */
    CHECK(put_one("{\"id\":\"desk\",\"name\":\"Desk 2\",\"settings\":{\"isLayout\":true}}", &result) ==
          FOS_SCENE_STORE_OK);
    char dropped[64] = "";
    fos_scene_store_change_t commit = {.staged = id, .source = "backend"};
    CHECK(fos_scene_store_apply(&commit, &result, dropped_cb, dropped) == FOS_SCENE_STORE_OK);
    CHECK(strcmp(dropped, "desk;") == 0);
    CHECK(read_entries(entries, 8) == 3);
    CHECK(strcmp(entries[0].id, "new") == 0 && strcmp(entries[1].id, "clock") == 0 &&
          strcmp(entries[2].id, "photo") == 0);
    CHECK(slot_of("clock") == clock_slot);
    body = fos_scene_store_read_scene("photo", &len);
    CHECK(body != NULL && strcmp(body, photo2) == 0);
    free(body);
    body = fos_scene_store_read_scene("new", &len);
    CHECK(body != NULL && strcmp(body, fresh) == 0);
    free(body);
    fos_scene_store_sweep();
    int full = 0;
    for (int slot = 0; slot < FOS_SCENE_STORE_SLOTS; slot++) full += slot_file_size(slot) > 0;
    CHECK(full == 3);

    /* A patch: the staged scenes with an order of the caller's, naming scenes
     * that stay as they are. A staged scene the order leaves out is nobody's. */
    id = fos_scene_store_stage_open();
    CHECK(stage_scene(id, desk, 3, &kept) == FOS_SCENE_STORE_OK && !kept);
    CHECK(stage_scene(id, "{\"id\":\"stray\"}", 3, &kept) == FOS_SCENE_STORE_OK && !kept);
    cJSON *order = cJSON_Parse("[\"photo\",\"desk\",\"clock\"]");
    fos_scene_store_change_t patch = {.staged = id, .order = order};
    dropped[0] = '\0';
    CHECK(fos_scene_store_apply(&patch, &result, dropped_cb, dropped) == FOS_SCENE_STORE_OK);
    CHECK(strcmp(dropped, "new;") == 0);
    CHECK(read_entries(entries, 8) == 3);
    CHECK(strcmp(entries[0].id, "photo") == 0 && strcmp(entries[1].id, "desk") == 0 &&
          strcmp(entries[2].id, "clock") == 0);
    cJSON_Delete(order);
    fos_scene_store_sweep();
    full = 0;
    for (int slot = 0; slot < FOS_SCENE_STORE_SLOTS; slot++) full += slot_file_size(slot) > 0;
    CHECK(full == 3);

    /* A scene found stored already that another change replaced meanwhile is
     * not that scene any more: the commit is refused and nothing changes. */
    id = fos_scene_store_stage_open();
    CHECK(stage_scene(id, clock, 100, &kept) == FOS_SCENE_STORE_OK && kept);
    CHECK(stage_scene(id, fresh, 100, &kept) == FOS_SCENE_STORE_OK && !kept);
    CHECK(put_one("{\"id\":\"clock\",\"name\":\"edited\"}", &result) == FOS_SCENE_STORE_OK);
    fos_scene_store_change_t stale = {.staged = id};
    CHECK(fos_scene_store_apply(&stale, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_MISSING_SCENE);
    CHECK(read_entries(entries, 8) == 3 && slot_of("new") < 0);
    fos_scene_store_sweep();
    full = 0;
    for (int slot = 0; slot < FOS_SCENE_STORE_SLOTS; slot++) full += slot_file_size(slot) > 0;
    CHECK(full == 3);

    /* Dropped: its files are given back and its id is nothing's. */
    id = fos_scene_store_stage_open();
    CHECK(stage_scene(id, fresh, 100, &kept) == FOS_SCENE_STORE_OK);
    CHECK(fos_scene_store_stage_begin(id) == FOS_SCENE_STORE_OK);
    CHECK(fos_scene_store_stage_write(id, "{\"id\":\"half", 11) == FOS_SCENE_STORE_OK);
    fos_scene_store_stage_drop(id);
    CHECK(fos_scene_store_stage_write(id, "\"}", 2) == FOS_SCENE_STORE_ERR_INVALID);
    CHECK(fos_scene_store_stage_begin(id) == FOS_SCENE_STORE_ERR_INVALID);
    fos_scene_store_change_t gone = {.staged = id};
    CHECK(fos_scene_store_apply(&gone, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_INVALID);
    full = 0;
    for (int slot = 0; slot < FOS_SCENE_STORE_SLOTS; slot++) full += slot_file_size(slot) > 0;
    CHECK(full == 3);

    /* A new staging ends the one before; a whole payload's split ends it too. */
    unsigned int earlier = fos_scene_store_stage_open();
    CHECK(stage_scene(earlier, fresh, 100, &kept) == FOS_SCENE_STORE_OK);
    id = fos_scene_store_stage_open();
    CHECK(id != earlier);
    CHECK(fos_scene_store_stage_begin(earlier) == FOS_SCENE_STORE_ERR_INVALID);
    fos_scene_store_change_t wrong = {.staged = earlier};
    CHECK(fos_scene_store_apply(&wrong, &result, NULL, NULL) == FOS_SCENE_STORE_ERR_INVALID);
    CHECK(stage_scene(id, fresh, 100, &kept) == FOS_SCENE_STORE_OK);
    CHECK(fos_scene_store_stage_begin(id) == FOS_SCENE_STORE_OK);
    fos_scene_store_remove_slots();
    CHECK(fos_scene_store_stage_write(id, "{}", 2) == FOS_SCENE_STORE_ERR_INVALID);
    CHECK(fos_scene_store_stage_end(id, &kept) == FOS_SCENE_STORE_ERR_INVALID);

    /* What is not one scene with an id of its own is refused where it ends,
     * and its file given back; the scenes before it stay staged. */
    fresh_dir();
    id = fos_scene_store_stage_open();
    CHECK(stage_scene(id, fresh, 100, &kept) == FOS_SCENE_STORE_OK);
    CHECK(stage_scene(id, "{\"name\":\"no id\"}", 100, &kept) == FOS_SCENE_STORE_ERR_INVALID);
    CHECK(stage_scene(id, "{\"id\":\"\"}", 100, &kept) == FOS_SCENE_STORE_ERR_INVALID);
    CHECK(stage_scene(id, fresh, 100, &kept) == FOS_SCENE_STORE_ERR_INVALID); /* twice */
    char deep[256] = "{\"id\":\"deep\",\"a\":";
    for (int i = 0; i < 40; i++) strcat(deep, "[");
    for (int i = 0; i < 40; i++) strcat(deep, "]");
    strcat(deep, "}");
    CHECK(stage_scene(id, deep, 100, &kept) == FOS_SCENE_STORE_ERR_INVALID);
    fos_scene_store_stage_counts(id, &written, &stored, NULL);
    CHECK(written == 1);
    full = 0;
    for (int slot = 0; slot < FOS_SCENE_STORE_SLOTS; slot++) full += slot_file_size(slot) > 0;
    CHECK(full == 1);
    /* A scene too big to ever be read back is refused as it comes. */
    char *huge = malloc(FOS_SCENE_STORE_MAX_BYTES + 64);
    memset(huge, 'x', FOS_SCENE_STORE_MAX_BYTES + 63);
    huge[FOS_SCENE_STORE_MAX_BYTES + 63] = '\0';
    const char *huge_head = "{\"id\":\"huge\",\"p\":\"";
    memcpy(huge, huge_head, strlen(huge_head));
    CHECK(stage_scene(id, huge, 60000, &kept) == FOS_SCENE_STORE_ERR_INVALID);
    free(huge);
    fos_scene_store_change_t rest = {.staged = id};
    CHECK(fos_scene_store_apply(&rest, &result, NULL, NULL) == FOS_SCENE_STORE_OK && result.scene_count == 1);

    /* As many scenes as a set holds, each asked room for and paced as any
     * write; one more is refused. */
    fresh_dir();
    fos_scene_store_hooks_t hooks = {.make_room = track_room, .pace = count_pace};
    fos_scene_store_set_hooks(&hooks);
    s_writes = 0;
    s_paced = 0;
    id = fos_scene_store_stage_open();
    char text[48];
    for (int i = 0; i < FOS_SCENE_STORE_SCENES; i++) {
        snprintf(text, sizeof(text), "{\"id\":\"s%d\"}", i);
        CHECK(stage_scene(id, text, 100, &kept) == FOS_SCENE_STORE_OK);
    }
    CHECK(s_writes == FOS_SCENE_STORE_SCENES && s_paced == FOS_SCENE_STORE_SCENES);
    CHECK(fos_scene_store_stage_begin(id) == FOS_SCENE_STORE_ERR_NO_SLOTS);
    fos_scene_store_change_t full_set = {.staged = id};
    CHECK(fos_scene_store_apply(&full_set, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    CHECK(result.scene_count == FOS_SCENE_STORE_SCENES);
    /* The whole set again, every scene changed: it fits beside itself. */
    id = fos_scene_store_stage_open();
    for (int i = 0; i < FOS_SCENE_STORE_SCENES; i++) {
        snprintf(text, sizeof(text), "{\"id\":\"s%d\",\"v\":2}", i);
        CHECK(stage_scene(id, text, 100, &kept) == FOS_SCENE_STORE_OK && !kept);
    }
    fos_scene_store_change_t again = {.staged = id};
    CHECK(fos_scene_store_apply(&again, &result, NULL, NULL) == FOS_SCENE_STORE_OK);
    body = fos_scene_store_read_scene("s127", &len);
    CHECK(body != NULL && strcmp(body, "{\"id\":\"s127\",\"v\":2}") == 0);
    free(body);
    /* A long scene asks for its room as it grows, and is paced each 2 KB. */
    fos_scene_store_sweep();
    s_writes = 0;
    s_paced = 0;
    char *big = scene_text("big", 'b', 200 * 1024);
    id = fos_scene_store_stage_open();
    CHECK(stage_scene(id, big, 5000, &kept) == FOS_SCENE_STORE_OK);
    /* Room asked for each 64 KB ahead; 41 writes of up to 5000 bytes, three
     * 2 KB pieces each. */
    CHECK(s_writes == 4 && s_paced == 123);
    fos_scene_store_stage_drop(id);
    free(big);
    fos_scene_store_hooks_t none = {0};
    fos_scene_store_set_hooks(&none);

    for (int i = 0; i < 3; i++) cJSON_free(want[i]);
    cJSON_free(want_default);
}

/* fos_json_guard.c's fos_log_event ends here; nothing this test runs logs. */
void frameos_nim_log_hook(const char *msg) { (void)msg; }

int main(void)
{
    snprintf(s_dir, sizeof(s_dir), "/tmp/fos_scene_store_%d", (int)getpid());
    mkdir(s_dir, 0700);
    fos_scene_store_set_dir(s_dir);

    test_add_list_read();
    test_stream();
    test_replace_writes_new_slot_keeps_old_until_sweep();
    test_delete();
    test_patch_order_membership_source();
    test_patch_from_a_tree();
    test_invalid_scenes();
    test_slots_run_out();
    test_repoint();
    test_sweep_needs_a_good_index();
    test_a_change_over_an_unreadable_index_is_refused();
    test_room_is_asked_with_the_file_open();
    test_a_full_store_still_removes_a_big_scene();
    test_recover_index_after_power_cut();
    test_the_store_knows_its_slot_files();
    test_slots_in_a_folder_of_their_own();
    test_old_index_without_bytes();
    test_origin_in_the_index();
    test_layouts_and_the_default();
    test_window_size_in_the_index();
    test_icon_in_the_index();
    test_category_in_the_index();
    test_opens_in_the_index();
    test_the_index_stays_readable();
    test_a_full_set_of_the_longest_entries();
    test_replace_all();
    test_every_2_kb_written_is_paced();
    test_a_set_file_from_its_scenes();
    test_a_whole_set_one_scene_at_a_time();
    test_a_whole_set_at_once_where_there_is_room();
    test_scenes_added_as_a_set();
    test_spares_kept_through_the_first_listing();
    test_a_set_staged_as_it_arrives();

    fresh_dir();
    rmdir(s_dir);
    printf("%d checks, %d failures\n", checks, failures);
    return failures == 0 ? 0 : 1;
}
