/*
 * What the scene store on the frame (fos_store.c) reads off untrusted text
 * without building a JSON tree: the scene objects of a store scene's
 * scenes.json, and where a stored scene came from. Pure C, no IDF: the host
 * test runs it (tests/test_fos_store_scan.c). The code editor's host
 * (fos_code.c) reads and writes its requests and answers with it too.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>

#define FOS_STORE_ORIGIN_ID_LEN 128 /* FOS_SCENE_STORE_ID_LEN */
#define FOS_STORE_ORIGIN_STORE_LEN 40

/* A stored scene as the last scan of the stored scenes read it (fos_store.c
 * scan_origins): its id, the hash the scene index gave its bytes, and the
 * store scene it came from ("" for none) at which version. */
typedef struct {
    char id[FOS_STORE_ORIGIN_ID_LEN];
    double hash;
    char store[FOS_STORE_ORIGIN_STORE_LEN];
    int v;
} fos_store_origin_t;

/* The row of `rows` for the scene `id` whose bytes hash to `hash`, or -1: a
 * scan reads a scene's file again only when no row says what it holds. Every
 * scene seen has a row, the ones from no store too: each read is a lookup by
 * name in /state, half a second on a 24 MB one, and a scan that read the
 * scenes not from the store every time held a reTerminal E1003's render at a
 * quarter of its core for 14 s whenever the store opened five minutes after
 * the last (2026-12-11). A hash below 0 (the index had none) is never found. */
int fos_store_origin_find(const fos_store_origin_t *rows, int count, const char *id, double hash);

/* The objects of a JSON array, by where they start and how long they are, up
 * to `max` of them. -1 when `json` is not an array of whole objects (anything
 * but objects in it, unbalanced brackets, an open string). */
int fos_store_split_scenes(const char *json, size_t len, const char **starts, size_t *lens, int max);

/* The store scene a stored scene came from: the scene's own `origin` (an
 * app's is not), the store's stamp ({href, storeSceneId, version, sceneId})
 * or the workspace's longer one (repositoryId, repositoryUrl, templateId and
 * templateName too, and a backend serves the keys sorted), read by its keys in
 * any order and never past its end. `store` gets the uuid ("" for none),
 * `*version` the version (0 for none). */
void fos_store_read_origin(const char *json, char *store, size_t store_len, int *version);

/* A scene object's own `"default": true` (the scene a frame boots to) made
 * `"default": null` in place, the same length: a scene installed from the
 * store does not take the frame's default from the owner. Keys of nested
 * objects are left alone. */
void fos_store_clear_default(char *scene, size_t len);

/* The value of `key` among the JSON object's own keys (not a nested
 * object's): where it starts and how long it is, a string with its quotes.
 * False without one, or when `json` is not an object. */
bool fos_store_find_key(const char *json, size_t len, const char *key, const char **value, size_t *value_len);
