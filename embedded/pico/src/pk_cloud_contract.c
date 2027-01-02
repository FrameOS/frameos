// Walker for the generated contract tables (pk_cloud_contract_gen.h). See
// pk_cloud_contract.h. The rules are the ESP32 walker's, line for line where
// a tree and a slice allow it: change one, change the other, and the corpus
// both replay says whether they still agree.
#include "pk_cloud_contract.h"

#include <math.h>
#include <string.h>

#include "pk_cloud_contract_gen.h"

// ------------------------------------------------------------- formats

static bool is_alpha(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
static bool is_alnum(char c) { return is_alpha(c) || (c >= '0' && c <= '9'); }

// ^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$
static bool is_iana_zone(const char *s)
{
    size_t len = strlen(s);
    if (len == 0 || !is_alpha(s[0])) return false;
    size_t segment = 0;
    for (size_t i = 0; i < len; i++) {
        char c = s[i];
        if (c == '/') {
            if (i == 0 || segment == 0 || i + 1 == len) return false;
            segment = 0;
        } else if (is_alnum(c) || c == '_' || c == '+' || c == '-') {
            segment++;
        } else {
            return false;
        }
    }
    return true;
}

static bool is_hex_digit(char c)
{
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

static bool is_html_hex_color(const char *s)
{
    if (strlen(s) != 7 || s[0] != '#') return false;
    for (int i = 1; i < 7; i++) {
        if (!is_hex_digit(s[i])) return false;
    }
    return true;
}

// 1..32 characters after trimming whitespace, no ':' and no newline.
static bool is_gpio_label(const char *s)
{
    if (strchr(s, ':') || strchr(s, '\n')) return false;
    size_t start = 0, end = strlen(s);
    while (start < end && (s[start] == ' ' || s[start] == '\t' || s[start] == '\r')) start++;
    while (end > start && (s[end - 1] == ' ' || s[end - 1] == '\t' || s[end - 1] == '\r')) end--;
    size_t len = end - start;
    return len >= 1 && len <= 32;
}

// A display driver key: a letter, then letters, digits, '_', '.' and '-'. No
// key of this profile takes one; every validator speaks every format.
static bool is_driver_key(const char *s)
{
    if (!is_alpha(s[0])) return false;
    for (const char *c = s; *c; c++) {
        if (!(is_alnum(*c) || *c == '_' || *c == '.' || *c == '-')) return false;
    }
    return true;
}

static bool matches_format(uint8_t format, const char *s)
{
    switch (format) {
        case PK_FMT_IANA_ZONE: return is_iana_zone(s);
        case PK_FMT_HTML_HEX_COLOR: return is_html_hex_color(s);
        case PK_FMT_GPIO_LABEL: return is_gpio_label(s);
        case PK_FMT_DRIVER_KEY: return is_driver_key(s);
        default: return true;
    }
}

// ---------------------------------------------------------- the values

static bool is_object(pk_json_slice_t value) { return value.len >= 2 && value.start[0] == '{'; }
static bool is_array(pk_json_slice_t value) { return value.len >= 2 && value.start[0] == '['; }

// How many members a container has, or -1 when it is not well-formed.
static int member_count(pk_json_slice_t container)
{
    pk_json_iter_t it;
    if (!pk_json_iter(container, &it)) return -1;
    int count = 0;
    while (pk_json_next(&it, NULL, NULL)) count++;
    return it.failed ? -1 : count;
}

// The member `name` of an object, as the first one written.
static bool member(pk_json_slice_t object, const char *name, pk_json_slice_t *out)
{
    pk_json_iter_t it;
    pk_json_slice_t key, value;
    if (!pk_json_iter(object, &it)) return false;
    while (pk_json_next(&it, &key, &value)) {
        if (pk_json_key_is(key, name)) {
            *out = value;
            return true;
        }
    }
    return false;
}

// A number against its rule's bounds (k_pk_rule_bounds: {min, max}).
static bool within_bounds(const pk_rule_t *rule, double n)
{
    const float *bounds = k_pk_rule_bounds[rule->bounds];
    if (rule->has_min && n < (double)bounds[0]) return false;
    if (rule->has_max && n > (double)bounds[1]) return false;
    return true;
}

// The longest string any rule bounds (a name's 256), and room to tell one
// that is longer from one that is not.
#define STRING_SCRATCH 320

// ----------------------------------------------------------- the walker

static bool validate_rule(int16_t index, pk_json_slice_t value)
{
    if (index < 0 || value.start == NULL || value.len == 0) return false;
    const pk_rule_t *rule = &k_pk_rules[index];
    switch (rule->kind) {
        case PK_RULE_BOOL: {
            bool flag;
            return pk_json_as_bool(value, &flag);
        }
        case PK_RULE_NULL:
            return pk_json_is_null(value);
        case PK_RULE_INT: {
            double n;
            if (!pk_json_as_double(value, &n)) return false;
            if (n != floor(n) || fabs(n) >= 9007199254740992.0) return false;
            if (!within_bounds(rule, n)) return false;
            if (rule->enum_count > 0) {
                for (int i = 0; i < rule->enum_count; i++) {
                    if ((double)k_pk_rule_int_enums[rule->enum_start + i] == n) return true;
                }
                return false;
            }
            return true;
        }
        case PK_RULE_NUMBER: {
            double n;
            return pk_json_as_double(value, &n) && within_bounds(rule, n);
        }
        case PK_RULE_STRING: {
            if (value.start[0] != '"') return false;
            // One at a time: the walk is one thread's and a string is a leaf.
            static char text[STRING_SCRATCH];
            if (!pk_json_as_string(value, text, sizeof(text))) {
                // Longer than any bound a rule of this profile states, or
                // no string a C program can hold: neither is taken.
                return false;
            }
            size_t len = strlen(text);
            if (rule->min_len >= 0 && len < (size_t)rule->min_len) return false;
            if (rule->max_len >= 0 && len > (size_t)rule->max_len) return false;
            if (rule->enum_count > 0) {
                bool found = false;
                for (int i = 0; i < rule->enum_count && !found; i++) {
                    found = strcmp(k_pk_rule_str_enums[rule->enum_start + i], text) == 0;
                }
                if (!found) return false;
            }
            return matches_format(rule->format, text);
        }
        case PK_RULE_OBJECT: {
            pk_json_iter_t it;
            pk_json_slice_t name, child;
            if (!is_object(value) || !pk_json_iter(value, &it)) return false;
            int count = 0;
            while (pk_json_next(&it, &name, &child)) {
                count++;
                bool known = false;
                for (int i = 0; i < rule->keys_count; i++) {
                    const pk_rule_key_t *key = &k_pk_rule_keys[rule->keys_start + i];
                    if (pk_json_key_is(name, key->name)) {
                        known = true;
                        if (!validate_rule(key->rule, child)) return false;
                        break;
                    }
                }
                if (!known && !rule->open) return false;
            }
            if (it.failed || count < rule->min_keys) return false;
            for (int i = 0; i < rule->keys_count; i++) {
                const pk_rule_key_t *key = &k_pk_rule_keys[rule->keys_start + i];
                if (key->required && !member(value, key->name, &child)) return false;
            }
            return true;
        }
        case PK_RULE_ARRAY: {
            pk_json_iter_t it;
            pk_json_slice_t item;
            if (!is_array(value) || !pk_json_iter(value, &it)) return false;
            int16_t items = k_pk_rule_children[rule->children_start];
            int count = 0;
            while (pk_json_next(&it, NULL, &item)) {
                count++;
                if (rule->max_items >= 0 && count > rule->max_items) return false;
                if (!validate_rule(items, item)) return false;
            }
            return !it.failed;
        }
        case PK_RULE_MAP: {
            pk_json_iter_t it;
            pk_json_slice_t name, entry;
            if (!is_object(value) || !pk_json_iter(value, &it)) return false;
            int16_t values = k_pk_rule_children[rule->children_start];
            int count = 0;
            while (pk_json_next(&it, &name, &entry)) {
                count++;
                if (rule->max_items >= 0 && count > rule->max_items) return false;
                // A key's length is its text's, as written between the quotes.
                size_t key_len = name.len >= 2 ? name.len - 2 : 0;
                if (rule->key_min_len >= 0 && key_len < (size_t)rule->key_min_len) return false;
                if (rule->key_max_len >= 0 && key_len > (size_t)rule->key_max_len) return false;
                if (!validate_rule(values, entry)) return false;
            }
            return !it.failed;
        }
        case PK_RULE_ANY_OF:
            for (int i = 0; i < rule->children_count; i++) {
                if (validate_rule(k_pk_rule_children[rule->children_start + i], value)) return true;
            }
            return false;
        default:
            return false;
    }
}

// The contract's `extraChecks`: what the rule language cannot say, done by
// hand in every validator.
static bool extra_checks(const char *key, pk_json_slice_t value)
{
    if (strcmp(key, "gpio_buttons") == 0) {
        // No pin appears twice.
        pk_json_iter_t outer;
        pk_json_slice_t a;
        if (!pk_json_iter(value, &outer)) return true;
        while (pk_json_next(&outer, NULL, &a)) {
            pk_json_slice_t pin_a, b, pin_b;
            double number_a, number_b;
            if (!member(a, "pin", &pin_a) || !pk_json_as_double(pin_a, &number_a)) continue;
            pk_json_iter_t rest = outer;
            while (pk_json_next(&rest, NULL, &b)) {
                if (member(b, "pin", &pin_b) && pk_json_as_double(pin_b, &number_b) && number_a == number_b) {
                    return false;
                }
            }
        }
    }
    if (strcmp(key, "palette") == 0) {
        // colorNames, when present, names every colour exactly once.
        pk_json_slice_t names, colors;
        if (member(value, "colorNames", &names) && is_array(names) && member(value, "colors", &colors) &&
            is_array(colors) && member_count(names) != member_count(colors)) {
            return false;
        }
    }
    return true;
}

static const pk_contract_setting_t *find_setting(pk_json_slice_t key)
{
    for (int i = 0; i < PK_CONTRACT_SETTINGS_COUNT; i++) {
        if (pk_json_key_is(key, k_pk_contract_settings[i].key)) return &k_pk_contract_settings[i];
    }
    return NULL;
}

bool pk_cloud_contract_setting_allowed(const char *key)
{
    if (key == NULL) return false;
    for (int i = 0; i < PK_CONTRACT_SETTINGS_COUNT; i++) {
        if (strcmp(k_pk_contract_settings[i].key, key) == 0) return true;
    }
    return false;
}

const char *pk_cloud_contract_check_settings(pk_json_slice_t settings)
{
    pk_json_iter_t it;
    pk_json_slice_t key, value;
    if (!is_object(settings) || member_count(settings) <= 0) return "invalid_settings";
    pk_json_iter(settings, &it);
    while (pk_json_next(&it, &key, NULL)) {
        if (find_setting(key) == NULL) return "setting_not_allowed";
    }
    pk_json_iter(settings, &it);
    while (pk_json_next(&it, &key, &value)) {
        const pk_contract_setting_t *setting = find_setting(key);
        if (!validate_rule(setting->rule, value) || !extra_checks(setting->key, value)) {
            return "invalid_settings";
        }
        pk_json_slice_t beside;
        if (setting->companion != PK_CONTRACT_NO_COMPANION &&
            !member(settings, k_pk_contract_settings[setting->companion].key, &beside)) {
            return "invalid_settings";
        }
    }
    return NULL;
}

pk_verb_standing_t pk_cloud_contract_verb(const char *verb, const char **scope, bool *content)
{
    if (scope) *scope = NULL;
    if (content) *content = false;
    if (verb == NULL) return PK_VERB_UNKNOWN;
    for (int i = 0; i < PK_CONTRACT_VERBS_COUNT; i++) {
        if (strcmp(k_pk_contract_verbs[i].verb, verb) == 0) {
            if (scope) *scope = k_pk_contract_scopes[k_pk_contract_verbs[i].scope];
            if (content) *content = k_pk_contract_verbs[i].content;
            return k_pk_contract_verbs[i].supported ? PK_VERB_SERVED : PK_VERB_UNSUPPORTED;
        }
    }
    return PK_VERB_UNKNOWN;
}
