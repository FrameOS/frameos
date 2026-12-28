#include "fos_settings_table.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "fos_defaults.h"
#include "frameos_display.h"
#include "fos_epaper_waveforms_gen.h"
#include "usb_disk_panel.h"

#include "fos_settings_store_gen.h"

const size_t k_fos_settings_count = FOS_SETTINGS_COUNT;

/* The contract's enums are the firmware's in order (an enum row's value is
 * its index in the contract's list). */
_Static_assert(FOS_RENDER_LOCAL == 0 && FOS_RENDER_REMOTE == 1, "render_mode: local, remote");
_Static_assert(FOS_CLICK_SOUNDS_SILENT == 0 && FOS_CLICK_SOUNDS_NORMAL == 1, "click_sounds: silent, normal");
_Static_assert(FOS_CPU_AUTO == 0 && FOS_CPU_BATTERY == 1 && FOS_CPU_PERFORMANCE == 2, "cpu_mode: auto, battery, performance");
_Static_assert(FOS_LED_GPIO == 0 && FOS_LED_GPIO_INVERTED == 1 && FOS_LED_WS2812 == 2, "led_type: gpio, gpio_inverted, ws2812");
_Static_assert(FOS_PARTIAL_AUTO == 0 && FOS_PARTIAL_TYPE1 == 1 && FOS_PARTIAL_TYPE2 == 2 && FOS_PARTIAL_TYPE3 == 3 &&
                   FOS_PARTIAL_OFF == 4,
               "partial_refresh: auto, type1, type2, type3, off");
_Static_assert(FOS_USB_INKS_RGB == 0 && FOS_USB_INKS_SPECTRA6 == 1, "usb_inks: rgb, spectra6");

const char *fos_setting_name(const fos_setting_t *row, fos_setting_name_t which)
{
    const char *name = row->names;
    for (int i = 0; i < (int)which; i++) name += strlen(name) + 1;
    /* A name the row has already is one byte: which of them, the first 1. */
    if (name[0] > 0 && name[0] <= FOS_SN_DESCRIBE) return fos_setting_name(row, (fos_setting_name_t)(name[0] - 1));
    return name;
}

const fos_setting_t *fos_setting_find(fos_setting_name_t which, const char *name)
{
    if (!name || !name[0]) return NULL;
    for (size_t i = 0; i < k_fos_settings_count; i++) {
        if (strcmp(fos_setting_name(&k_fos_settings[i], which), name) == 0) return &k_fos_settings[i];
    }
    return NULL;
}

static void *field(const fos_setting_t *row, const fos_config_t *config)
{
    return (char *)config + row->offset;
}

int32_t fos_setting_get(const fos_setting_t *row, const fos_config_t *config)
{
    const void *p = field(row, config);
    switch (row->type) {
    case FOS_ST_BOOL: return *(const bool *)p;
    case FOS_ST_I8: return *(const int8_t *)p;
    case FOS_ST_MILLI: return (int32_t)(*(const float *)p * 1000.0f);
    default: break;
    }
    if (row->size == 1) return *(const uint8_t *)p;
    if (row->size == 2) return *(const uint16_t *)p;
    return (int32_t)*(const uint32_t *)p;
}

void fos_setting_put(const fos_setting_t *row, fos_config_t *config, int32_t value)
{
    void *p = field(row, config);
    switch (row->type) {
    case FOS_ST_BOOL: *(bool *)p = value != 0; return;
    case FOS_ST_I8: *(int8_t *)p = (int8_t)value; return;
    case FOS_ST_MILLI: *(float *)p = (float)value / 1000.0f; return;
    case FOS_ST_STR: return;
    default: break;
    }
    if (row->size == 1) *(uint8_t *)p = (uint8_t)value;
    else if (row->size == 2) *(uint16_t *)p = (uint16_t)value;
    else *(uint32_t *)p = (uint32_t)value;
}

static bool put_str(const fos_setting_t *row, fos_config_t *config, const char *text)
{
    size_t len = strlen(text);
    if (len >= row->size || len < (size_t)row->min) return false;
    memcpy(field(row, config), text, len + 1);
    return true;
}

void fos_settings_defaults(fos_config_t *config)
{
    for (size_t i = 0; i < k_fos_settings_count; i++) {
        const fos_setting_t *row = &k_fos_settings[i];
        if (row->type != FOS_ST_STR) {
            fos_setting_put(row, config, row->def.i);
        } else if (row->def.s) {
            snprintf(fos_setting_str(row, config), row->size, "%s", row->def.s);
        }
    }
}

/* An enum's index by its name (any case), or by the index itself. */
static int enum_index(const fos_setting_t *row, const char *text)
{
    for (int i = 0; i <= row->max; i++) {
        if (strcasecmp(text, row->enum_names[i]) == 0) return i;
    }
    if (text[0] >= '0' && text[0] <= '9' && text[1] == '\0' && text[0] - '0' <= row->max) return text[0] - '0';
    return -1;
}

const char *fos_setting_set_text(const fos_setting_t *row, fos_config_t *config, const char *text, char *why,
                                 size_t why_len)
{
    long long value;
    if (row->type == FOS_ST_STR) {
        if ((row->flags & FOS_SF_DASH_CLEARS) && strcmp(text, "-") == 0) text = "";
        if (put_str(row, config, text)) return NULL;
        snprintf(why, why_len, "%u to %u characters", (unsigned)row->min, (unsigned)row->size - 1);
        return why;
    }
    if (row->type == FOS_ST_BOOL) {
        value = atoi(text) != 0 || strcasecmp(text, "true") == 0 || strcasecmp(text, "on") == 0;
    } else if (row->type == FOS_ST_ENUM) {
        value = enum_index(row, text);
        if (value < 0) {
            size_t used = (size_t)snprintf(why, why_len, "one of");
            for (int i = 0; i <= row->max && used < why_len; i++) {
                used += (size_t)snprintf(why + used, why_len - used, "%s %s", i ? "," : "", row->enum_names[i]);
            }
            return why;
        }
    } else {
        char *end = NULL;
        if (row->type == FOS_ST_MILLI) {
            double number = strtod(text, &end);
            value = (long long)(number * 1000.0 + (number < 0 ? -0.5 : 0.5));
        } else {
            value = strtoll(text, &end, 10);
        }
        if (end == text || *end != '\0') {
            snprintf(why, why_len, "want a number");
            return why;
        }
        if (row->flags & FOS_SF_PIN) {
            /* -1 is none; the pin a row holds is its own driver's claim. */
            if (value < -1) value = -1;
            const char *reserved =
                value >= 0 && value != fos_setting_get(row, config) ? fos_config_gpio_pin_reserved((int)value) : NULL;
            if (reserved) {
                snprintf(why, why_len, "GPIO %lld: %s", value, reserved);
                return why;
            }
        } else if (value < row->min || value > row->max) {
            if (!(row->flags & FOS_SF_CLAMP)) {
                if (row->type == FOS_ST_MILLI) {
                    snprintf(why, why_len, "want %g to %g", row->min / 1000.0, row->max / 1000.0);
                } else {
                    snprintf(why, why_len, "want %ld to %ld", (long)row->min, (long)row->max);
                }
                return why;
            }
            value = value < row->min ? row->min : row->max;
        }
        if ((row->flags & FOS_SF_FLOOR60) && value > 0 && value < 60) value = 60;
    }
    fos_setting_put(row, config, (int32_t)value);
    return NULL;
}

unsigned fos_settings_apply_json(const cJSON *obj, fos_config_t *config, fos_setting_name_t which,
                                 const char **refused)
{
    unsigned out = 0;
    for (size_t i = 0; i < k_fos_settings_count; i++) {
        const fos_setting_t *row = &k_fos_settings[i];
        if (row->flags & FOS_SF_CUSTOM_APPLY) continue;
        const char *name = fos_setting_name(row, which);
        const cJSON *item = name[0] ? cJSON_GetObjectItem(obj, name) : NULL;
        if (!item) continue;
        if (row->type == FOS_ST_STR) {
            if (!cJSON_IsString(item)) goto bad;
            char *now = fos_setting_str(row, config);
            if (strcmp(now, item->valuestring) == 0) continue;
            if (!put_str(row, config, item->valuestring)) goto bad;
        } else if (row->type == FOS_ST_MILLI) {
            /* Kept as sent, not rounded to the thousandths NVS stores. */
            if (!cJSON_IsNumber(item) || item->valuedouble * 1000.0 < row->min ||
                item->valuedouble * 1000.0 > row->max) {
                goto bad;
            }
            float *now = field(row, config);
            if (*now == (float)item->valuedouble) continue;
            *now = (float)item->valuedouble;
        } else {
            int32_t value;
            if (row->type == FOS_ST_BOOL) {
                if (!cJSON_IsBool(item)) goto bad;
                value = cJSON_IsTrue(item);
            } else if (row->type == FOS_ST_ENUM) {
                if (!cJSON_IsString(item)) goto bad;
                value = enum_index(row, item->valuestring);
                /* A mode a newer plane knows is the default here. */
                if (value < 0 && (row->flags & FOS_SF_ENUM_FALLBACK)) value = row->def.i;
                if (value < 0) goto bad;
            } else {
                if (!cJSON_IsNumber(item) || item->valuedouble < row->min || item->valuedouble > row->max) goto bad;
                value = (int32_t)item->valuedouble;
                if ((row->flags & FOS_SF_FLOOR60) && value > 0 && value < 60) value = 60;
            }
            int32_t was = fos_setting_get(row, config);
            if (value == was) continue;
            if ((row->flags & FOS_SF_PIN) && value >= 0 && fos_config_gpio_pin_reserved(value)) goto bad;
            fos_setting_put(row, config, value);
            if (row->hook == FOS_SH_AUTO_ROTATE && value) out |= FOS_APPLY_AUTO_ROTATE_ON;
        }
        out |= FOS_APPLY_CHANGED;
        if (row->flags & FOS_SF_RESTART) out |= FOS_APPLY_RESTART;
        if (row->hook == FOS_SH_USB_DISK) out |= FOS_APPLY_USB_DISK;
        if (row->hook == FOS_SH_FRONTLIGHT) out |= FOS_APPLY_FRONTLIGHT;
        if (row->hook == FOS_SH_EMDX) out |= FOS_APPLY_EMDX;
        continue;
    bad:
        /* The contract checked a cloud push: what is left is a buffer it
         * does not fit, and the verb is refused whole. A backend's value is
         * left as it was. */
        if (refused) *refused = name;
        if (which == FOS_SN_SETTING) return out | FOS_APPLY_REFUSED;
    }
    return out;
}

int fos_settings_reserved_pin(const cJSON *obj, const fos_config_t *config, fos_setting_name_t which,
                              const char **key, const char **why)
{
    for (size_t i = 0; i < k_fos_settings_count; i++) {
        const fos_setting_t *row = &k_fos_settings[i];
        if (!(row->flags & FOS_SF_PIN)) continue;
        const char *name = fos_setting_name(row, which);
        const cJSON *item = name[0] ? cJSON_GetObjectItem(obj, name) : NULL;
        if (!cJSON_IsNumber(item)) continue;
        int pin = (int)item->valuedouble;
        if (pin < 0 || pin == fos_setting_get(row, config)) continue; /* -1: none */
        const char *reason = fos_config_gpio_pin_reserved(pin);
        if (reason) {
            *key = name;
            *why = reason;
            return pin;
        }
    }
    return -1;
}

void fos_settings_change_append(char *out, size_t out_len, const char *key, const char *value)
{
    size_t used = strlen(out);
    if (used >= out_len) return;
    snprintf(out + used, out_len - used, "%s%s=%s", used ? "," : "", key, value);
}

static const char *row_text(const fos_setting_t *row, const fos_config_t *config, char *buf, size_t len)
{
    int32_t value = fos_setting_get(row, config);
    switch (row->type) {
    case FOS_ST_STR: return fos_setting_str(row, (fos_config_t *)config);
    case FOS_ST_BOOL: return value ? "true" : "false";
    /* Outside the enum is a value nobody chose (EPD_WAVEFORM_UNSET): its first. */
    case FOS_ST_ENUM: return row->enum_names[value >= 0 && value <= row->max ? value : 0];
    case FOS_ST_MILLI: snprintf(buf, len, "%.2f", (double)*(const float *)field(row, config)); return buf;
    case FOS_ST_I8: snprintf(buf, len, "%ld", (long)value); return buf;
    default: snprintf(buf, len, "%lu", (unsigned long)(uint32_t)value); return buf;
    }
}

void fos_settings_describe_rows(const fos_config_t *before, const fos_config_t *after, char *out, size_t out_len)
{
    for (size_t i = 0; i < k_fos_settings_count; i++) {
        const fos_setting_t *row = &k_fos_settings[i];
        if (!(row->flags & FOS_SF_DESCRIBE)) continue;
        if (memcmp(field(row, before), field(row, after), row->size) == 0) continue;
        if (row->type == FOS_ST_STR && strcmp(field(row, before), field(row, after)) == 0) continue;
        char buf[24];
        fos_settings_change_append(out, out_len, fos_setting_name(row, FOS_SN_DESCRIBE),
                                   row_text(row, after, buf, sizeof(buf)));
    }
}

void fos_settings_report(cJSON *obj, const fos_config_t *config)
{
    for (size_t i = 0; i < k_fos_settings_count; i++) {
        const fos_setting_t *row = &k_fos_settings[i];
        if (!(row->flags & FOS_SF_REPORT)) continue;
        const char *name = fos_setting_name(row, FOS_SN_FRAME);
        if (row->type == FOS_ST_BOOL) {
            cJSON_AddBoolToObject(obj, name, fos_setting_get(row, config));
        } else if (row->type == FOS_ST_ENUM || row->type == FOS_ST_STR) {
            char buf[24];
            cJSON_AddStringToObject(obj, name, row_text(row, config, buf, sizeof(buf)));
        } else if (row->type == FOS_ST_MILLI) {
            cJSON_AddNumberToObject(obj, name, *(const float *)field(row, config));
        } else if (row->type == FOS_ST_I8) {
            cJSON_AddNumberToObject(obj, name, fos_setting_get(row, config));
        } else {
            cJSON_AddNumberToObject(obj, name, (uint32_t)fos_setting_get(row, config));
        }
    }
}
