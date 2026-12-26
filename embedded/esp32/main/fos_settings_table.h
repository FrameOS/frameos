#pragma once

/* Every setting of the firmware as one row (embedded/esp32/settings-store.json,
 * generated into fos_settings_store_gen.h with the cloud contract's ranges,
 * enums and restarts): where it lives in fos_config_t and in NVS, the name
 * the console's `set` knows it by, its contract key (a cloud set_settings)
 * and its frame.json key (a backend's settings poll). One walk of the table
 * per place a setting is read, written, set, applied, logged or reported;
 * what is really per key (a preset, a time zone, a list of buttons) stays by
 * hand next to the walk. Pure: no IDF, host-tested
 * (tests/test_fos_settings_table.c). */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "cJSON.h"
#include "fos_config.h"

typedef enum {
    FOS_ST_BOOL = 0,
    FOS_ST_U8,
    FOS_ST_I8,
    FOS_ST_U16,
    FOS_ST_U32,
    FOS_ST_MILLI, /* a float, in NVS as a u32 of thousandths */
    FOS_ST_STR,
    FOS_ST_ENUM, /* an index into the row's names */
} fos_setting_type_t;

/* What a change sets going, beyond the config. */
typedef enum { FOS_SH_NONE = 0, FOS_SH_USB_DISK, FOS_SH_FRONTLIGHT, FOS_SH_AUTO_ROTATE, FOS_SH_EMDX } fos_setting_hook_t;

#define FOS_SF_RESTART (1u << 0)
#define FOS_SF_PIN (1u << 1)
#define FOS_SF_CLAMP (1u << 2)
#define FOS_SF_READ_CHECK (1u << 3)
#define FOS_SF_FLOOR60 (1u << 4)
#define FOS_SF_DASH_CLEARS (1u << 5)
#define FOS_SF_ERASE_EMPTY (1u << 6)
#define FOS_SF_CUSTOM_LOAD (1u << 7)
#define FOS_SF_CUSTOM_SAVE (1u << 8)
#define FOS_SF_CUSTOM_APPLY (1u << 9)
#define FOS_SF_DESCRIBE (1u << 10)
#define FOS_SF_REPORT (1u << 11)
#define FOS_SF_ENUM_FALLBACK (1u << 12)
#define FOS_SF_NVS32 (1u << 13)

typedef struct {
    /* console \0 nvs \0 contract \0 frame.json \0 log line, "" = none, and a
     * name the row has already as one byte, which of them (the first is 1):
     * read through fos_setting_name alone. */
    const char *names;
    uint16_t offset, size;
    uint8_t type, hook;
    uint16_t flags;
    int32_t min, max; /* a string's min is its least length */
    union {
        int32_t i;
        const char *s;
    } def;
    const char *const *enum_names;
} fos_setting_t;

typedef enum {
    FOS_SN_CONSOLE = 0,
    FOS_SN_NVS,
    FOS_SN_SETTING,
    FOS_SN_FRAME,
    FOS_SN_DESCRIBE,
} fos_setting_name_t;

extern const fos_setting_t k_fos_settings[];
extern const size_t k_fos_settings_count;

const char *fos_setting_name(const fos_setting_t *row, fos_setting_name_t which);
const fos_setting_t *fos_setting_find(fos_setting_name_t which, const char *name);

/* A number row's value (a bool 0/1, an enum its index, a milli row in
 * thousandths) and its write. */
int32_t fos_setting_get(const fos_setting_t *row, const fos_config_t *config);
void fos_setting_put(const fos_setting_t *row, fos_config_t *config, int32_t value);
static inline char *fos_setting_str(const fos_setting_t *row, fos_config_t *config)
{
    return (char *)config + row->offset;
}

/* Every row's default (load_defaults, after its memset). */
void fos_settings_defaults(fos_config_t *config);

/* The console's `set <name> <text>`: NULL when set, else why not (into
 * `why`). A pin a row does not hold yet is checked against the chip's
 * reserved pads (fos_config_gpio_pin_reserved). */
const char *fos_setting_set_text(const fos_setting_t *row, fos_config_t *config, const char *text, char *why,
                                 size_t why_len);

/* A plane's push: each row whose name in `which` (FOS_SN_SETTING: a cloud
 * set_settings, its values checked by the contract already; FOS_SN_FRAME:
 * the backend poll's `frame` object, a value out of range left as it was)
 * is in `obj` and is not FOS_SF_CUSTOM_APPLY. Returns FOS_APPLY_* bits;
 * FOS_APPLY_REFUSED with `*refused` the key when a cloud value does not
 * fit (the verb is refused whole). A backend value that does not fit, or a
 * reserved pin, is left as it was and named in `*refused` too, for the log. */
#define FOS_APPLY_CHANGED (1u << 0)
#define FOS_APPLY_RESTART (1u << 1)
#define FOS_APPLY_USB_DISK (1u << 2)
#define FOS_APPLY_AUTO_ROTATE_ON (1u << 3)
#define FOS_APPLY_FRONTLIGHT (1u << 4)
#define FOS_APPLY_REFUSED (1u << 5)
#define FOS_APPLY_EMDX (1u << 6)
unsigned fos_settings_apply_json(const cJSON *obj, fos_config_t *config, fos_setting_name_t which,
                                 const char **refused);

/* Before a cloud push is applied: the first pin row in `obj` naming a pin
 * the chip cannot spare (one the row does not hold already), or -1. */
int fos_settings_reserved_pin(const cJSON *obj, const fos_config_t *config, fos_setting_name_t which,
                              const char **key, const char **why);

/* "key=value" for each FOS_SF_DESCRIBE row that differs, appended to `out`
 * (the `settings:*` log lines of what a push changed). */
void fos_settings_change_append(char *out, size_t out_len, const char *key, const char *value);
void fos_settings_describe_rows(const fos_config_t *before, const fos_config_t *after, char *out, size_t out_len);

/* The FOS_SF_REPORT rows under their frame.json names (the cloud hello's
 * `hardware`). */
void fos_settings_report(cJSON *obj, const fos_config_t *config);
