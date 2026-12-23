#include "fos_buttons.h"
#include "fos_board.h"
#include "fos_button_timing.h"

#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>

#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"

#include "driver/gpio.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "esp_sleep.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "soc/soc_caps.h"
#if SOC_PM_SUPPORT_EXT1_WAKEUP
#include "driver/rtc_io.h"
#endif

#include "fos_buzzer.h"
#include "fos_client.h"
#include "fos_config.h"
#include "fos_events.h"
#include "fos_events_gen.h"
#include "fos_frontlight.h"
#include "fos_i2c.h"
#include "fos_mem.h"
#include "fos_touch.h"
#include "fos_voice.h"
#include "fos_voice_binding.h"
#include "fos_voice_hold.h"
#include "fos_wake.h"
#include "frameos_nim.h"

static const char *TAG = "fos_buttons";

/* Edges, not presses: a press and its release take two. The render task
 * drains the queue only between passes, so this is how many edges a render
 * can sit on — an E1004 refresh is ~30 s. At 16 the ninth press of a burst
 * was dropped; 64 keeps 32 presses. Items are 8 bytes (the label is read
 * from the config when the event is delivered): 512 bytes of internal RAM. */
#define BUTTON_QUEUE_LEN 64
/* The debounce (a lockout after each accepted edge) and the press kinds the
 * buzzer sounds are fos_button_timing.c's, on the contract's numbers. */
#define BUTTON_POLL_MS 20

typedef struct {
    uint8_t index; /* into s_buttons, which only a restart rebinds */
    uint8_t level; /* 0: pressed (the line is pulled up), 1: released */
    bool wake;     /* the down that woke the chip from deep sleep, stamped at boot */
    /* An `up` of a key a voice hold took (docs/voice-chat.md): the
     * dispatcher delivers the edge and makes no `button` of the press. */
    bool claimed;
    /* When this task saw the edge, ms since boot (esp_timer), low 32 bits:
     * the dispatcher measures the hold and the double-press window from it,
     * not from when the render task got round to the queue. Widened back to
     * 64 bits on delivery (fos_wake_edge_at_ms), so it wraps only for an edge
     * that sat in the queue for 49 days. */
    uint32_t at_ms;
} fos_button_event_t;

static QueueHandle_t s_queue = NULL;
static bool s_started = false;
/* The keys this task reads: the configured GPIO keys, then the board's own on
 * its IO expander (fos_board_expander_keys: the AMOLED 1.75's PWR) or a GPIO
 * that reads high (fos_board_extras: the AMOLED 2.06's PWR), which no
 * setting names. Fixed at start, as the config's are: a new gpio_buttons
 * takes a restart. */
static fos_gpio_button_t s_buttons[FOS_GPIO_BUTTONS_MAX];
static size_t s_button_count = 0;
/* The board's keys connect to 3.3 V and read high while pressed
 * (fos_board_extras' keys_high); everything above button_level works on the
 * level of a key to ground, 0 while pressed. */
static bool s_keys_high = false;
/* The one key of the board's own that reads high while pressed beside keys to
 * ground (fos_board_extras' high_key_pin: the AMOLED 2.06's PWR), -1 for
 * none. */
static int s_high_key_pin = -1;

static bool board_keys_high(void)
{
    const fos_board_extras_t *extras = fos_board_extras(fos_config()->hardware_preset);
    return extras && extras->keys_high;
}

/* This boot's wake, when a button caused it (fos_buttons_wake_boot). */
static int s_wake_pin = -1;
static char s_wake_label[FOS_GPIO_BUTTON_LABEL_LEN] = "";
static uint64_t s_wake_mask = 0;
/* Each key's debounce and press kinds (fos_button_timing.h): `down` is
 * "a press was accepted, or the key was down at boot". */
static fos_button_timing_t s_timing[FOS_GPIO_BUTTONS_MAX];
/* The press is in the queue (or the key was held at boot): its release has a
 * slot reserved and must follow, or the dispatcher would hold the key forever
 * and its `up` would never decide anything. */
static bool s_release_owed[FOS_GPIO_BUTTONS_MAX];
/* What this key's press clicked, so the hold and the release sound to
 * match: nothing (held at boot, or no buzzer), a press, the second press of
 * a double press, the third of a triple press, or a refused press. */
typedef enum { CLICK_NONE = 0, CLICK_PRESS, CLICK_DOUBLE, CLICK_TRIPLE, CLICK_REFUSED } click_t;
static click_t s_clicked[FOS_GPIO_BUTTONS_MAX];
/* The dispatcher still has a `press`, `doublePress` or `longPress` to
 * deliver for this key (fos_button_timing_busy, 100 ms of slack for the tick
 * that delivers it). Written by the button task each poll, read by the render
 * task (fos_buttons_busy): a bool, so no torn read. */
static volatile bool s_busy[FOS_GPIO_BUTTONS_MAX];
#define BUTTON_BUSY_SLACK_MS 100
static bool s_enabled[FOS_GPIO_BUTTONS_MAX];
/* The pin the battery read has borrowed (fos_buttons_lend_pin), -1 for none:
 * written by the task that reads the battery, read by the button task. */
static int s_lent_pin = -1;
/* Given back, a key's pull charges what the pad's analog spell let the
 * divider pull it to: a look before that would be a press. One poll. */
#define BUTTON_RETURN_SETTLE_MS BUTTON_POLL_MS
/* The voice keys (docs/voice-chat.md): the keys whose long press the frame's
 * event map binds to `voiceChat` (fos_voice_binding.c; REFRESH on the
 * E1001/E1002 presets), each with its hold. The map is read again whenever
 * the config's copy changes (a settings pull, a cloud push, the console), so
 * a new binding holds from the next press. While a hold claims a key its up
 * clicks nothing and carries `claimed`. */
static bool s_voice_key[FOS_GPIO_BUTTONS_MAX];
static fos_voice_hold_t s_hold[FOS_GPIO_BUTTONS_MAX];
/* The volume keys on a board rendered on the server (docs/audio.md "Volume
 * keys on a board rendered on the server", fos_voice_binding_volume): the
 * keys whose press or long press the frame's map binds to the frame's
 * volume, on a key whose press is a press at its `up` (no rule binds its
 * double press). Read with the voice keys. */
static bool s_volume_key[FOS_GPIO_BUTTONS_MAX];
/* The screen lock (docs/buttons.md "The screen lock"): a voice key held on a
 * locked screen is declined like any other refused start. */
bool fos_screen_locked;

/* A locked frame sleeps, and a deep sleep ends the runtime that knew it was
 * locked: kept here through the sleep (RTC memory), as values. `rule` is the
 * rule of the frame's event map it was locked by (the dispatcher's
 * `lockRule`, -1 for none), `wakes` the label that rule names its keys by
 * ("DOWN+UP": two held together), or "" when anything at the frame may wake
 * it. */
#define LOCK_KEPT_MAGIC 0x4c6f636bu
typedef struct {
    uint32_t magic;
    int16_t rule;
    char wakes[FOS_GPIO_BUTTON_LABEL_LEN * 4];
} lock_kept_t;
/* Not initialised, so none of it is in the image: what it holds counts only
 * with the magic, after a deep sleep (fos_screen_lock_kept, which the boot
 * asks before anything reads it: main.c). */
static RTC_NOINIT_ATTR lock_kept_t s_lock_kept;

void fos_screen_lock(bool locked, const char *wakes, int rule)
{
    if (locked) {
        /* Said again at a wake (fos_screen_lock_kept): the same values. */
        s_lock_kept.magic = LOCK_KEPT_MAGIC;
        s_lock_kept.rule = (int16_t)rule;
        /* A list that does not fit is no list: anything wakes it. */
        if (!wakes || strlcpy(s_lock_kept.wakes, wakes, sizeof(s_lock_kept.wakes)) >= sizeof(s_lock_kept.wakes)) {
            s_lock_kept.wakes[0] = '\0';
        }
    }
    if (locked == fos_screen_locked) return;
    fos_screen_locked = locked;
    if (!locked) s_lock_kept.magic = 0;
    fos_frontlight_apply();
    fos_client_screen_locked(locked);
}

bool fos_screen_lock_kept(int *rule)
{
    /* Only a deep sleep keeps it: any other reset unlocks, as it always did
     * (and may leave RTC memory as it was). */
    if (esp_reset_reason() != ESP_RST_DEEPSLEEP || s_lock_kept.magic != LOCK_KEPT_MAGIC) {
        s_lock_kept.magic = 0;
        return false;
    }
    if (rule) *rule = s_lock_kept.rule;
    return true;
}

/* Whether `label` is one of the keys that unlock the screen it is locked
 * with (`wakes`, above). False when it is not locked so, or by no list. */
static bool lock_wake_key(const char *label)
{
    if (s_lock_kept.magic != LOCK_KEPT_MAGIC || !label[0]) return false;
    size_t len = strlen(label);
    for (const char *at = s_lock_kept.wakes; *at;) {
        const char *end = strchr(at, '+');
        size_t part = end ? (size_t)(end - at) : strlen(at);
        if (part == len && strncmp(at, label, len) == 0) return true;
        at += part + (end ? 1 : 0);
    }
    return false;
}

/* The map the voice keys were last read from: 1 KB, in PSRAM where there is
 * some (fos_cold_calloc). Without it the keys are read every time. */
static char *s_bound_map = NULL;
static bool s_bound_once = false;

static void refresh_voice_keys(const fos_config_t *config)
{
    if (s_bound_once && s_bound_map && strcmp(s_bound_map, config->event_map) == 0) return;
    s_bound_once = true;
    if (!s_bound_map) s_bound_map = fos_cold_calloc(1, FOS_EVENT_MAP_LEN);
    if (s_bound_map) strlcpy(s_bound_map, config->event_map, FOS_EVENT_MAP_LEN);
    char labels[FOS_GPIO_BUTTONS_MAX][FOS_VOICE_BINDING_LABEL_LEN];
    size_t bound = fos_voice_binding_labels(config->event_map, labels, FOS_GPIO_BUTTONS_MAX);
    for (size_t i = 0; i < s_button_count; i++) {
        bool voice = false;
        for (size_t j = 0; s_enabled[i] && j < bound && !voice; j++) {
            voice = strcasecmp(s_buttons[i].label, labels[j]) == 0;
        }
        if (voice != s_voice_key[i]) {
            ESP_LOGI(TAG, "GPIO %d (%s) held %s", s_buttons[i].pin, s_buttons[i].label,
                     voice ? "starts the voice chat" : "is the scene's again");
        }
        s_voice_key[i] = voice;
    }
    /* The keys whose pair the dispatcher holds back for a third press: the
     * third down sounds as one (the labels array is the voice keys', reused). */
    bound = fos_voice_binding_triple_labels(config->event_map, labels, FOS_GPIO_BUTTONS_MAX);
    for (size_t i = 0; i < config->gpio_button_count; i++) {
        bool triple = false;
        for (size_t j = 0; j < bound && !triple; j++) {
            triple = strcasecmp(config->gpio_buttons[i].label, labels[j]) == 0;
        }
        s_timing[i].triple = triple;
    }
    /* The keys a rule binds a double press of: only their second down sounds
     * as one. Any other key's quick second press is a press like the first
     * (docs/buttons.md: two presses are two presses). */
    bound = fos_voice_binding_double_labels(config->event_map, labels, FOS_GPIO_BUTTONS_MAX);
    for (size_t i = 0; i < config->gpio_button_count; i++) {
        bool pair = s_timing[i].triple;
        for (size_t j = 0; j < bound && !pair; j++) {
            pair = strcasecmp(config->gpio_buttons[i].label, labels[j]) == 0;
        }
        s_timing[i].pair = pair;
    }
    /* Not on this task's 3 KB stack: what a binding says is read again at
     * the key's up, on the render task. */
    static fos_volume_binding_t binding;
    for (size_t i = 0; i < s_button_count; i++) {
        char role[16];
        if (!fos_board_key_role(config->hardware_preset, s_buttons[i].label, role, sizeof(role))) role[0] = '\0';
        s_volume_key[i] =
            s_enabled[i] && !s_timing[i].pair &&
            (fos_voice_binding_volume(config->event_map, s_buttons[i].label, role, s_buttons[i].pin,
                                      FOS_BUTTON_ACTION_PRESS, &binding) ||
             fos_voice_binding_volume(config->event_map, s_buttons[i].label, role, s_buttons[i].pin,
                                      FOS_BUTTON_ACTION_LONG_PRESS, &binding));
    }
}

static bool key_claimed(size_t index)
{
    return fos_voice_hold_claimed(&s_hold[index]);
}

/* Before the per-key loop, on the levels the last poll accepted: a voice key
 * down a long press starts a session, its release after that ends it. A
 * refused start (no microphone, voice chat off, a session still answering)
 * sounds the dull pair, so the hold is known to have been seen and declined;
 * the key stays claimed until it is let go either way, so the hold makes no
 * `longPress` the map would send round again. A key the map stops binding
 * mid-hold keeps its claim to the release. */
static void voice_keys_sample(const fos_config_t *config, int64_t now)
{
    for (size_t i = 0; i < s_button_count; i++) {
        if (!s_voice_key[i] && !s_hold[i].active) continue;
        /* Another key down too: the two held together are the Back key
         * (docs/buttons.md), not a voice hold. */
        bool others = false;
        for (size_t j = 0; j < s_button_count && !others; j++) others = j != i && s_timing[j].down;
        switch (fos_voice_hold_sample(&s_hold[i], s_timing[i].down, others, now)) {
        case FOS_VOICE_HOLD_START:
            if (fos_screen_locked || !fos_voice_begin()) fos_buzzer_reject_down();
            break;
        case FOS_VOICE_HOLD_END:
            fos_voice_end();
            break;
        default:
            break;
        }
    }
}

static void json_escape(const char *src, char *dst, size_t dst_len)
{
    if (!dst_len) return;
    size_t out = 0;
    for (size_t in = 0; src[in] && out + 1 < dst_len; in++) {
        char c = src[in];
        if ((c == '"' || c == '\\') && out + 2 < dst_len) {
            dst[out++] = '\\';
            dst[out++] = c;
        } else if ((unsigned char)c >= 0x20) {
            dst[out++] = c;
        }
    }
    dst[out] = '\0';
}

static void log_dropped(int pin)
{
    ESP_LOGW(TAG, "button event queue full, dropping GPIO %d", pin);
    char dropped[160];
    snprintf(dropped, sizeof(dropped),
             "{\"event\":\"button:dropped\",\"source\":\"esp32\",\"pin\":%d,"
             "\"reason\":\"queue-full\"}", pin);
    frameos_nim_log_hook(dropped);
}

static int64_t now_ms(void)
{
    return esp_timer_get_time() / 1000;
}

static bool enqueue_event(size_t index, int level, bool wake, int64_t at_ms)
{
    if (!s_queue) return false;
    fos_button_event_t event = {
        .index = (uint8_t)index,
        .level = (uint8_t)(level != 0),
        .wake = wake,
        .claimed = level != 0 && key_claimed(index),
        .at_ms = (uint32_t)at_ms,
    };
    if (xQueueSend(s_queue, &event, 0) != pdTRUE) {
        log_dropped(s_buttons[index].pin);
        return false;
    }
    /* A live press wakes the render task so the scene hears it now, not at the
     * end of a wait slice — and that is all. Whether a frame is drawn is the
     * runtime's call: it asks for one when a listener took the press or the
     * scene dispatched "render" (frameos_nim_render_requested). This used to be
     * fos_client_render_now(), which refreshed the panel for every press,
     * heard or not. The replayed wake press needs no nudge: the boot's first
     * pass processes the queue anyway (fos_buttons_woke_by_button). */
    if (!wake) fos_client_wake_for_events();
    return true;
}

/* Releases this task still owes the queue: each has a slot reserved. */
static size_t releases_owed(size_t count)
{
    size_t owed = 0;
    for (size_t i = 0; i < count; i++) {
        if (s_release_owed[i]) owed++;
    }
    return owed;
}

static void press_edge(size_t index, size_t count, int64_t at_ms)
{
    /* Room for the press AND its release, on top of the releases already
     * owed: an accepted press is always followed by its release. Only this
     * task sends (the render task only takes), so the reservation holds. */
    /* Book it either way: the hold is timed from here. A refused press is
     * one the dispatcher never hears, so it pairs with nothing (below). */
    int nth = fos_button_timing_press(&s_timing[index], at_ms);
    if (uxQueueSpacesAvailable(s_queue) < releases_owed(count) + 2) {
        /* Not received: say so with the dull click instead of the bright one. */
        log_dropped(s_buttons[index].pin);
        s_clicked[index] = CLICK_REFUSED;
        s_timing[index].twice = s_timing[index].thrice = false;
        fos_buzzer_reject_down();
        return;
    }
    if (!enqueue_event(index, 0, false, at_ms)) {
        s_clicked[index] = CLICK_NONE;
        s_timing[index].twice = s_timing[index].thrice = false;
        return;
    }
    s_release_owed[index] = true;
    /* Registered: click now, from this task, so the feedback does not wait
     * for the render task (which may be 30 s into a panel refresh). A `down`
     * clicks; the second down of a double press (the dispatcher makes it a
     * `doublePress`, by the same rule on the same stamps) clicks higher, and
     * the third of a triple press (a key the frame's map binds three times)
     * higher still.
     * Every `up` is the same lower click. A held key sounds each second
     * (hold_sounds); the `press` a short tap becomes 350 ms after its `up`
     * adds no sound: its clicks were the down and the up. */
    s_clicked[index] = nth == 3 ? CLICK_TRIPLE : nth == 2 ? CLICK_DOUBLE : CLICK_PRESS;
    if (nth == 3) fos_buzzer_triple_down();
    else if (nth == 2) fos_buzzer_double_down();
    else fos_buzzer_click_down();
}

/* A key still down: the long-press sound once, at longPressMs held, the key
 * that woke the chip too (counted from its wake click): the moment the
 * scene hears its `longPress` (the dispatcher's tick). Nothing after it,
 * which would talk over what the long press started. Not for the second
 * press of a double press: no long press comes of it. */
static void hold_sounds(size_t index, int64_t now_ms)
{
    if (!fos_button_timing_hold_tick(&s_timing[index], now_ms)) return;
    if (s_clicked[index] != CLICK_PRESS) return;
    /* A key a voice hold claims counts no seconds: the frame is listening,
     * and the buzzer sits next to the microphone. */
    if (key_claimed(index)) return;
    fos_buzzer_long_press();
}

static void release_edge(size_t index, int64_t at_ms)
{
    fos_button_timing_release(&s_timing[index], at_ms, NULL);
    /* A voice key lets go silently: the session's own sounds say what
     * happened, and the up edge carries `claimed` (enqueue_event). The claim
     * holds from the hold's start to this release (fos_voice_hold_sample
     * runs on the previous poll's levels, so it still holds here); the next
     * poll's voice_keys_sample ends the session. */
    bool claimed = key_claimed(index);
    click_t clicked = s_clicked[index];
    if (claimed) clicked = CLICK_NONE;
    /* Only a press the dispatcher heard as one can start a double press (or
     * go on to a triple): not a refused one, not a key down since boot, not
     * one a voice hold took. The wake press is one. */
    bool heard = clicked == CLICK_PRESS || clicked == CLICK_DOUBLE || clicked == CLICK_TRIPLE;
    if (!heard) {
        s_timing[index].tap_ended = false;
        s_timing[index].pair_ended = false;
    }
    if (s_release_owed[index]) {
        enqueue_event(index, 1, false, at_ms); /* its slot was reserved */
        s_release_owed[index] = false;
    }
    s_clicked[index] = CLICK_NONE;
    /* Every up is the same lower click: a tap's, a double or triple press's,
     * a long press's (its seconds were sounded while it was held). */
    if (heard) fos_buzzer_click_up();
    else if (clicked == CLICK_REFUSED) fos_buzzer_reject_up();
}

/* A key's level as a GPIO key reads (0 while pressed): an expander key's
 * from the expander's input register, read once a poll for all of them
 * (s_expander_in, -1 when the read failed: every expander key up). */
static int s_expander_in = -1;

static void read_expander(void)
{
    for (size_t i = 0; i < s_button_count; i++) {
        if (!s_enabled[i] || !FOS_BUTTON_IS_EXPANDER(s_buttons[i].pin)) continue;
        uint8_t value = 0;
        s_expander_in = fos_i2c_expander_input(&value) == ESP_OK ? value : -1;
        return;
    }
}

static int button_level(const fos_gpio_button_t *button)
{
    if (button->pin == FOS_BUTTON_TOUCH_KEY) return fos_touch_key_down() ? 0 : 1;
    if (!FOS_BUTTON_IS_EXPANDER(button->pin)) {
        /* The board's own key that reads high (fos_board_extras' high_key_pin). */
        if (button->pin == s_high_key_pin) return gpio_get_level(button->pin) ^ 1;
        return gpio_get_level(button->pin) ^ (s_keys_high ? 1 : 0);
    }
    if (s_expander_in < 0) return 1;
    int bit = button->pin - FOS_BUTTON_EXPANDER_BASE;
    return (s_expander_in >> bit) & 1 ? 0 : 1;
}

/* A board's rotary encoder (fos_board_encoder_pins: the CrowPanel watch's
 * crown). Both phases are read on every edge and each quarter step of the
 * quadrature counted (Elecrow's lesson 4 table); back at rest, both phases
 * high, two or more steps one way are a detent. A detent is a `button` press
 * of NEXT (one way) or PREV (the other), said as a press and not as edges:
 * no double-press window holds it back, and two quick detents are two
 * presses (input_state.nim takes a `button` that is no edge as it is). The
 * roles, next and prev, move the keys' ring (docs/jsx-ui.md "Keys"). */
static int s_enc_pin[2] = {-1, -1};
static uint8_t s_enc_state = 3;
static int s_enc_steps = 0;
static int s_enc_detents = 0; /* signed, the render task takes them */
static int s_enc_moves = 0;   /* every detent, for the task's tick */

static void encoder_isr(void *arg)
{
    (void)arg;
    static const int8_t k_step[16] = {0, 1, -1, 0, -1, 0, 0, 1, 1, 0, 0, -1, 0, -1, 1, 0};
    uint8_t now = (uint8_t)((gpio_get_level(s_enc_pin[0]) << 1) | gpio_get_level(s_enc_pin[1]));
    s_enc_steps += k_step[(s_enc_state << 2) | now];
    s_enc_state = now;
    if (now != 3) return;
    int detent = s_enc_steps >= 2 ? 1 : s_enc_steps <= -2 ? -1 : 0;
    s_enc_steps = 0;
    if (!detent) return;
    __atomic_fetch_add(&s_enc_detents, detent, __ATOMIC_RELAXED);
    __atomic_fetch_add(&s_enc_moves, 1, __ATOMIC_RELAXED);
}

static void encoder_start(const char *hardware_preset)
{
    if (!fos_board_encoder_pins(hardware_preset, &s_enc_pin[0], &s_enc_pin[1])) return;
    gpio_config_t io = {
        .pin_bit_mask = (1ULL << s_enc_pin[0]) | (1ULL << s_enc_pin[1]),
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .intr_type = GPIO_INTR_ANYEDGE,
    };
    gpio_install_isr_service(0); /* ESP_ERR_INVALID_STATE when installed: fine */
    if (gpio_config(&io) != ESP_OK || gpio_isr_handler_add(s_enc_pin[0], encoder_isr, NULL) != ESP_OK ||
        gpio_isr_handler_add(s_enc_pin[1], encoder_isr, NULL) != ESP_OK) {
        s_enc_pin[0] = s_enc_pin[1] = -1;
    }
}

/* A key another chip answers by flipping a line while it is down
 * (fos_board_toggle_key: the CrowPanel watch's power key, whose STC8G flips
 * GPIO14 every 150 to 200 ms, the bench 2026-11-26). A flip after 400 ms
 * without one is a press of HOME, said as a press like a detent; the flips
 * after it are the same press held. */
#define TOGGLE_QUIET_MS 400
static int s_toggle_pin = -1;
static int s_toggle_presses = 0;

static void buttons_task(void *arg)
{
    fos_config_t *config = fos_config();
    read_expander();
    for (size_t i = 0; i < s_button_count; i++) {
        if (!s_enabled[i]) continue;
        int level = button_level(&s_buttons[i]);
        fos_button_timing_init(&s_timing[i], level, now_ms());
        /* Held at boot: no press was queued, but its release is real. */
        s_release_owed[i] = s_timing[i].down;
        s_clicked[i] = CLICK_NONE;
        if (s_buttons[i].pin != s_wake_pin) {
            /* A frame that slept locked wakes to the first of the keys that
             * unlock it, and the other is down by the time the chip looks:
             * its press began at the reset too, or the two held together
             * were one key and a half, and never the pair that unlocks. */
            if (s_timing[i].down && fos_screen_lock_kept(NULL) && lock_wake_key(s_buttons[i].label)) {
                s_timing[i].pressed_at_ms = 0;
                enqueue_event(i, 0, true, 0);
            }
            continue;
        }
        /* The key that woke the chip: its down clicked at boot
         * (fos_buttons_wake_boot), and from here on it is a press like any
         * other, so holding it is a long press and a quick second tap a
         * double press. The chip cannot see a key while it boots (0.75 s on
         * the E1002, most of it the bootloader checking the app), so the
         * first look decides the stamps:
         * - still down: the press began at the reset (esp_timer 0), so the
         *   hold counts from there: its duns, and the `longPress` its `up`
         *   makes, match the hold the finger made;
         * - already up: a tap. Its `down` and `up` are stamped now, when they
         *   were first seen, so the double-press window opens now and a
         *   second tap within doublePressMs pairs with it. A second tap made
         *   and let go entirely during the boot is not seen. */
        if (s_timing[i].down) {
            s_clicked[i] = CLICK_PRESS;
            s_timing[i].pressed_at_ms = 0;
            enqueue_event(i, 0, true, 0);
        } else {
            int64_t seen_ms = now_ms();
            enqueue_event(i, 0, true, seen_ms);
            fos_button_timing_press(&s_timing[i], seen_ms);
            s_release_owed[i] = true;
            s_clicked[i] = CLICK_PRESS;
            release_edge(i, seen_ms);
        }
    }

    for (size_t i = 0; i < s_button_count; i++) fos_voice_hold_init(&s_hold[i]);
    int enc_moves = 0;
    int toggle_level = s_toggle_pin >= 0 ? gpio_get_level(s_toggle_pin) : 0;
    int64_t toggle_at = 0;

    while (true) {
        int64_t now = now_ms();
        if (s_toggle_pin >= 0 && gpio_get_level(s_toggle_pin) != toggle_level) {
            toggle_level ^= 1;
            if (now - toggle_at > TOGGLE_QUIET_MS) {
                __atomic_fetch_add(&s_toggle_presses, 1, __ATOMIC_RELAXED);
                __atomic_fetch_add(&s_enc_moves, 1, __ATOMIC_RELAXED);
            }
            toggle_at = now;
        }
        /* The crown turned or the toggle key pressed: a tick, and the render
         * task woken to take it. */
        int moves = __atomic_load_n(&s_enc_moves, __ATOMIC_RELAXED);
        if (moves != enc_moves) {
            enc_moves = moves;
            fos_buzzer_click_down();
            fos_client_wake_for_events();
        }
        /* The voice keys first, on the levels the last poll accepted: a
         * release seen this poll is queued claimed, and the next poll ends
         * the session. */
        refresh_voice_keys(config);
        read_expander();
        voice_keys_sample(config, now);
        int lent_pin = __atomic_load_n(&s_lent_pin, __ATOMIC_ACQUIRE);
        for (size_t i = 0; i < s_button_count; i++) {
            if (!s_enabled[i]) continue;
            const fos_gpio_button_t *button = &s_buttons[i];
            /* Its pin is an ADC input for now (fos_buttons_lend_pin): the
             * key keeps the level it had. */
            if (button->pin == lent_pin) continue;
            /* Both edges, as `down` and `up`: the hardware layer a scene can
             * hear as it is, and what the Nim dispatcher makes `press`,
             * `doublePress` and `longPress` out of (frameos/input_state.nim),
             * the same on every host. The first change of level is the edge, stamped with
             * the poll that saw it, and bounce after it is locked out
             * (fos_button_timing_sample): a 20 ms tap is a tap, and a tap
             * made while the render task is 30 s into a refresh is still a
             * tap when the queue is drained. */
            switch (fos_button_timing_sample(&s_timing[i], button_level(button), now)) {
            case FOS_BUTTON_EDGE_PRESS:
                press_edge(i, s_button_count, now);
                break;
            case FOS_BUTTON_EDGE_RELEASE:
                /* A key held at boot is `down` already: its release is real. */
                if (s_timing[i].down) release_edge(i, now);
                break;
            default:
                if (s_timing[i].down) hold_sounds(i, now);
                break;
            }
            s_busy[i] = fos_button_timing_busy(&s_timing[i], now, BUTTON_BUSY_SLACK_MS);
        }
        vTaskDelay(pdMS_TO_TICKS(BUTTON_POLL_MS));
    }
}

esp_err_t fos_buttons_start(void)
{
    if (s_started) return ESP_OK;
    fos_config_t *config = fos_config();
    s_button_count = 0;
    for (size_t i = 0; i < config->gpio_button_count && s_button_count < FOS_GPIO_BUTTONS_MAX; i++) {
        s_buttons[s_button_count++] = config->gpio_buttons[i];
    }
    fos_board_key_t keys[FOS_GPIO_BUTTONS_MAX];
    size_t key_count = fos_board_expander_keys(config->hardware_preset, keys, FOS_GPIO_BUTTONS_MAX);
    for (size_t i = 0; i < key_count && s_button_count < FOS_GPIO_BUTTONS_MAX; i++) {
        fos_gpio_button_t *button = &s_buttons[s_button_count++];
        button->pin = (int8_t)FOS_BUTTON_EXPANDER_PIN(keys[i].pin);
        strlcpy(button->label, keys[i].label, sizeof(button->label));
    }
    const fos_board_extras_t *extras = fos_board_extras(config->hardware_preset);
    s_keys_high = board_keys_high();
    s_high_key_pin = -1;
    if (extras && extras->high_key && extras->high_key_pin >= 0 && s_button_count < FOS_GPIO_BUTTONS_MAX) {
        fos_gpio_button_t *button = &s_buttons[s_button_count++];
        button->pin = extras->high_key_pin;
        strlcpy(button->label, extras->high_key, sizeof(button->label));
        s_high_key_pin = extras->high_key_pin;
    }
    if (extras && extras->touch_key && s_button_count < FOS_GPIO_BUTTONS_MAX) {
        fos_gpio_button_t *button = &s_buttons[s_button_count++];
        button->pin = FOS_BUTTON_TOUCH_KEY;
        strlcpy(button->label, extras->touch_key, sizeof(button->label));
    }
    if (s_button_count == 0) {
        ESP_LOGI(TAG, "no GPIO buttons configured");
        return ESP_OK;
    }

    s_queue = xQueueCreate(BUTTON_QUEUE_LEN, sizeof(fos_button_event_t));
    if (!s_queue) {
        return ESP_ERR_NO_MEM;
    }

    bool any_enabled = false;
    for (size_t i = 0; i < s_button_count; i++) {
        s_enabled[i] = false;
        const fos_gpio_button_t *button = &s_buttons[i];
        if (FOS_BUTTON_IS_EXPANDER(button->pin) || button->pin == FOS_BUTTON_TOUCH_KEY) {
            /* The expander's pin: an input already (TCA9554 pins power up as
             * inputs). The bus comes up after the buttons (fos_i2c_init):
             * until it answers, every poll reads the key up. */
            s_enabled[i] = true;
            any_enabled = true;
            continue;
        }
        /* A stored spec from before the parser refused these (or a pin a
         * driver has since claimed): configuring a pull-up on a flash pad
         * here is what turns a bad setting into a boot loop. Skip, say so. */
        const char *reserved = fos_config_gpio_pin_reserved(button->pin);
        if (reserved != NULL) {
            ESP_LOGW(TAG, "GPIO %d (%s) skipped: %s", button->pin, button->label, reserved);
            continue;
        }
        gpio_config_t gpio = {
            .pin_bit_mask = 1ULL << button->pin,
            .mode = GPIO_MODE_INPUT,
            .pull_up_en = s_keys_high ? GPIO_PULLUP_DISABLE : GPIO_PULLUP_ENABLE,
            .pull_down_en = s_keys_high ? GPIO_PULLDOWN_ENABLE : GPIO_PULLDOWN_DISABLE,
            .intr_type = GPIO_INTR_DISABLE,
        };
        /* The board's high key has a pull-up and an inverter of its own: no
         * pull of the chip's on it. */
        if (button->pin == s_high_key_pin) {
            gpio.pull_up_en = GPIO_PULLUP_DISABLE;
            gpio.pull_down_en = GPIO_PULLDOWN_DISABLE;
        }
        esp_err_t err = gpio_config(&gpio);
        if (err != ESP_OK) {
            ESP_LOGW(TAG, "GPIO %d (%s) config failed: %s", button->pin, button->label, esp_err_to_name(err));
            continue;
        }
        s_enabled[i] = true;
        any_enabled = true;
        ESP_LOGI(TAG, "listening on GPIO %d (%s)", button->pin, button->label);
    }
    if (!any_enabled) {
        vQueueDelete(s_queue);
        s_queue = NULL;
        return ESP_ERR_INVALID_STATE;
    }

    /* One line naming the pins and labels this frame is listening on. Half of
     * "I pressed the button and nothing happened" is not knowing which pin the
     * board actually wired, and which label a scene has to match. */
    {
        char list[352];
        size_t used = 0;
        list[0] = '\0';
        for (size_t i = 0; i < s_button_count && used + 1 < sizeof(list); i++) {
            if (!s_enabled[i]) continue;
            char label[FOS_GPIO_BUTTON_LABEL_LEN * 2];
            json_escape(s_buttons[i].label, label, sizeof(label));
            int written = snprintf(list + used, sizeof(list) - used,
                                   "%s{\"pin\":%d,\"label\":\"%s\",\"wake\":%s}",
                                   used ? "," : "", s_buttons[i].pin, label,
                                   s_buttons[i].pin != s_high_key_pin && fos_buttons_pin_can_wake(s_buttons[i].pin)
                                       ? "true"
                                       : "false");
            if (written < 0 || (size_t)written >= sizeof(list) - used) break;
            used += (size_t)written;
        }
        char line[416];
        snprintf(line, sizeof(line),
                 "{\"event\":\"buttons:listening\",\"source\":\"esp32\",\"buttons\":[%s]}",
                 list);
        frameos_nim_log_hook(line);
    }

    encoder_start(config->hardware_preset);
    s_toggle_pin = fos_board_toggle_key(config->hardware_preset);
    if (s_toggle_pin >= 0) {
        gpio_config_t io = {.pin_bit_mask = 1ULL << s_toggle_pin, .mode = GPIO_MODE_INPUT};
        if (gpio_config(&io) != ESP_OK) s_toggle_pin = -1;
    }
    BaseType_t created = xTaskCreate(buttons_task, "fos_buttons", 3072, NULL, 4, NULL);
    if (created != pdPASS) {
        vQueueDelete(s_queue);
        s_queue = NULL;
        return ESP_ERR_NO_MEM;
    }
    s_started = true;
    return ESP_OK;
}

/* A key's event as values (fos_input_t): its pin, its label and the role
 * its board gives it (fos_board_key_role: the PhotoPainter's KEY1 is its
 * Action key, an LCD's BOOT its Screen key, a reTerminal's LEFT points left),
 * none for a key it names none of: the runtime then takes the label's
 * default (docs/buttons.md). */
static void key_input(fos_input_t *input, uint8_t event, int pin, const char *label, int8_t action)
{
    memset(input, 0, sizeof(*input));
    input->event = event;
    input->action = action;
    input->code = pin;
    snprintf(input->label, sizeof(input->label), "%s", label);
    if (!fos_board_key_role(fos_config()->hardware_preset, label, input->role, sizeof(input->role))) {
        input->role[0] = '\0';
    }
}

static int64_t s_last_edge_ms = 0; /* fos_buttons_last_edge_us */

int64_t fos_buttons_last_edge_us(void)
{
    return s_last_edge_ms * 1000;
}

/* One key's `gpio` edge to the dispatcher (the render task's). */
static void dispatch_edge(size_t index, int level, bool wake, bool claimed, int64_t at_ms)
{
    const fos_gpio_button_t *button = &s_buttons[index];
    char label[FOS_GPIO_BUTTON_LABEL_LEN * 2];
    json_escape(button->label, label, sizeof(label));
    /* A `gpio` edge and when it was seen, nothing more: `action` is
     * `down` or `up` (the line's level), `wake` whether it booted the
     * chip, `atMs` the button task's clock (esp_timer, the
     * CLOCK_MONOTONIC the Nim side reads too), and the role the board
     * gives the key. The `up`'s `durationMs` and the `button` the edges
     * add up to (`press`, `longPress`, two keys held together) are the Nim
     * dispatcher's (input_state.nim), timed from `atMs`. */
    fos_input_t input;
    key_input(&input, FOS_EVENT_ID_GPIO, button->pin, button->label, level == 0 ? 0 : 1);
    input.flags = FOS_INPUT_LEVEL | FOS_INPUT_STAMPED | (wake ? FOS_INPUT_WAKE : 0) |
                  /* A voice hold took this press: the dispatcher makes no
                   * `button` of it (docs/voice-chat.md). */
                  (claimed ? FOS_INPUT_CLAIMED : 0);
    input.at_ms = at_ms;
    /* `driver`: a press is hardware talking, and the contract lets it say
     * input and nothing else. fos_events.c hands it to the scene and asks
     * for the render when a listener took it; this is the render task, so
     * the runtime lock is free. */
    bool dispatched = fos_events_dispatch_input(FOS_ORIGIN_DRIVER, &input) == FOS_EVENT_DONE;
    /* Into the frame log, not just the serial console: a press used to
     * leave no trace anywhere a user can see. When a scene ignores it the
     * interpreter says so (runEvent:noListenerMatched), but that only
     * helps if you can first tell the press was registered at all. */
    char line[256];
    snprintf(line, sizeof(line),
             "{\"event\":\"gpio\",\"source\":\"esp32\",\"pin\":%d,"
             "\"label\":\"%s\",\"level\":%d,\"action\":\"%s\",\"dispatched\":%s,\"wake\":%s}",
             button->pin, label, level,
             level == 0 ? FOS_GPIO_ACTION_DOWN : FOS_GPIO_ACTION_UP,
             dispatched ? "true" : "false", wake ? "true" : "false");
    frameos_nim_log_hook(line);
    /* `dispatched` is whether a listener heard the edge or the `button`
     * it made: a scene that listens only for presses hears nothing on a
     * first `down`. A runtime that is not up says so itself. */
    if (!dispatched) {
        ESP_LOGD(TAG, "gpio edge: no listener heard it");
    }
}

/* ------------------------------------- volume keys rendered on the server */

/* The render task's view of the keys: which are down, as the edges it
 * handed on say, and the volume key whose down waits for its up to say
 * whether the press is the board's (-1 none). */
static bool s_edge_down[FOS_GPIO_BUTTONS_MAX];
static int s_volume_held = -1;
static int64_t s_volume_down_at = 0;
static bool s_volume_down_wake = false;

/* The held down goes on as it came: the press is the plane's after all. */
static void volume_let_go(void)
{
    if (s_volume_held < 0) return;
    size_t index = (size_t)s_volume_held;
    s_volume_held = -1;
    dispatch_edge(index, 0, s_volume_down_wake, false, s_volume_down_at);
}

/* A down the board may keep: a volume key on a board rendered on the server,
 * with no other key down (two together are the plane's: Back, the lock) and
 * the screen not locked. Its edges are stamped, so held back to its up they
 * make the same press on the plane as they would have. */
static bool volume_hold_down(size_t index, int64_t at_ms, bool wake)
{
    if (!s_volume_key[index] || fos_client_renders_locally() || fos_screen_locked) return false;
    for (size_t j = 0; j < s_button_count; j++) {
        if (j != index && s_edge_down[j]) return false;
    }
    s_volume_held = (int)index;
    s_volume_down_at = at_ms;
    s_volume_down_wake = wake;
    return true;
}

/* The up of the held key: its press or long press, run here when the map's
 * first rule for it is a volume command. */
static bool volume_take_up(size_t index, int64_t at_ms)
{
    const fos_config_t *config = fos_config();
    const fos_gpio_button_t *button = &s_buttons[index];
    char role[16];
    if (!fos_board_key_role(config->hardware_preset, button->label, role, sizeof(role))) role[0] = '\0';
    const char *action =
        at_ms - s_volume_down_at >= FOS_BUTTON_LONG_PRESS_MS ? FOS_BUTTON_ACTION_LONG_PRESS : FOS_BUTTON_ACTION_PRESS;
    fos_volume_binding_t binding;
    if (!fos_voice_binding_volume(config->event_map, button->label, role, button->pin, action, &binding)) return false;
    s_volume_held = -1;
    fos_events_dispatch_mapped(FOS_EVENT_BUTTON, binding.rule, binding.emit, binding.as);
    return true;
}

/* A press the crown or the toggle key makes whole (NEXT, PREV, HOME). */
static void dispatch_press(int pin, const char *label)
{
    fos_input_t input;
    key_input(&input, FOS_EVENT_ID_BUTTON, pin, label, 0 /* press */);
    if (!fos_client_renders_locally() && !fos_screen_locked) {
        fos_volume_binding_t binding;
        if (fos_voice_binding_volume(fos_config()->event_map, label, input.role, pin, FOS_BUTTON_ACTION_PRESS,
                                     &binding)) {
            fos_events_dispatch_mapped(FOS_EVENT_BUTTON, binding.rule, binding.emit, binding.as);
            return;
        }
    }
    fos_events_dispatch_input(FOS_ORIGIN_DRIVER, &input);
}

void fos_buttons_process_events(void)
{
    if (!s_queue) return;
    if (__atomic_load_n(&s_enc_detents, __ATOMIC_RELAXED) != 0 ||
        __atomic_load_n(&s_toggle_presses, __ATOMIC_RELAXED) != 0) {
        s_last_edge_ms = now_ms();
    }
    /* The crown's detents, one press each (encoder_isr). */
    for (int n = __atomic_exchange_n(&s_enc_detents, 0, __ATOMIC_RELAXED); n != 0; n += n > 0 ? -1 : 1) {
        dispatch_press(s_enc_pin[n > 0 ? 0 : 1], n > 0 ? "NEXT" : "PREV");
    }
    for (int n = __atomic_exchange_n(&s_toggle_presses, 0, __ATOMIC_RELAXED); n > 0; n--) {
        dispatch_press(s_toggle_pin, "HOME");
    }

    fos_button_event_t event;
    while (xQueueReceive(s_queue, &event, 0) == pdTRUE) {
        if (event.index >= s_button_count) continue;
        size_t index = event.index;
        int64_t at_ms = fos_wake_edge_at_ms(event.at_ms, now_ms());
        if (at_ms > s_last_edge_ms) s_last_edge_ms = at_ms;
        /* Another key's edge while a volume key's down waits: that down
         * goes on first, and the two are the plane's. */
        if (s_volume_held >= 0 && (size_t)s_volume_held != index) volume_let_go();
        if (event.level == 0) {
            s_edge_down[index] = true;
            /* A key takes the voice chat's notice off too, and still does
             * what it does (docs/voice-chat.md). */
            fos_client_notice_dismiss();
            if (!event.claimed && volume_hold_down(index, at_ms, event.wake)) continue;
        } else {
            s_edge_down[index] = false;
            if (s_volume_held == (int)index) {
                if (!event.claimed && volume_take_up(index, at_ms)) continue;
                volume_let_go();
            }
        }
        dispatch_edge(index, event.level, event.wake, event.claimed, at_ms);
    }
    /* Time passing (a key still held is a `longPress` each second, a short
     * press whose double-press window closed a `press`) is the caller's
     * tick, after the touch queue is drained too (fos_client.c
     * process_input_events). */
}

/* ------------------------------------------------------- deep-sleep wake */

/* The chip's wake-capable pin set, as a GPIO bit mask. */
static uint64_t wake_valid_mask(void)
{
#if SOC_PM_SUPPORT_EXT1_WAKEUP
    /* ext1 monitors RTC IOs only (GPIO0-21 on the S3). */
    uint64_t mask = 0;
    for (int pin = 0; pin < SOC_GPIO_PIN_COUNT && pin < 64; pin++) {
        if (rtc_gpio_is_valid_gpio((gpio_num_t)pin)) mask |= 1ULL << pin;
    }
    return mask;
#elif SOC_GPIO_SUPPORT_DEEPSLEEP_WAKEUP
    return SOC_GPIO_DEEP_SLEEP_WAKE_VALID_GPIO_MASK; /* GPIO0-5 on the C3 */
#else
    return 0;
#endif
}

static void button_pins(const fos_config_t *config, int *pins, size_t *count)
{
    size_t n = 0;
    for (size_t i = 0; i < config->gpio_button_count && n < FOS_GPIO_BUTTONS_MAX; i++) {
        pins[n++] = config->gpio_buttons[i].pin;
    }
    *count = n;
}

bool fos_buttons_lend_pin(int pin)
{
    if (!s_started || pin < 0) return false;
    bool listens = false;
    for (size_t i = 0; i < s_button_count && !listens; i++) {
        listens = s_enabled[i] && s_buttons[i].pin == pin;
    }
    if (!listens) return false;
    __atomic_store_n(&s_lent_pin, pin, __ATOMIC_RELEASE);
    /* A poll that looked at the flag before it was set may still be reading
     * the pin: two polls for it to finish while the pad is still a key's. */
    vTaskDelay(pdMS_TO_TICKS(2 * BUTTON_POLL_MS));
    return true;
}

void fos_buttons_return_pin(int pin)
{
    if (pin < 0 || __atomic_load_n(&s_lent_pin, __ATOMIC_ACQUIRE) != pin) return;
    /* The input fos_buttons_start made it, without gpio_config's log line
     * at every battery read. */
    gpio_set_direction((gpio_num_t)pin, GPIO_MODE_INPUT);
    gpio_set_pull_mode((gpio_num_t)pin, s_keys_high ? GPIO_PULLDOWN_ONLY : GPIO_PULLUP_ONLY);
    vTaskDelay(pdMS_TO_TICKS(BUTTON_RETURN_SETTLE_MS));
    __atomic_store_n(&s_lent_pin, -1, __ATOMIC_RELEASE);
}

bool fos_buttons_pin_can_wake(int pin)
{
    if (pin < 0 || pin > 63) return false;
    return (wake_valid_mask() & (1ULL << pin)) != 0;
}

void fos_buttons_wake_boot(void)
{
    uint64_t status = 0;
    esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
#if SOC_PM_SUPPORT_EXT1_WAKEUP
    if (cause == ESP_SLEEP_WAKEUP_EXT1) status = esp_sleep_get_ext1_wakeup_status();
#endif
#if SOC_GPIO_SUPPORT_DEEPSLEEP_WAKEUP
    if (cause == ESP_SLEEP_WAKEUP_GPIO) status = esp_sleep_get_gpio_wakeup_status();
#endif
    /* The touch panel's line (fos_touch.c, an ext0 wake): a wake like a
     * key's, so the first pass renders; the finger itself reaches the scene
     * through the touch task once it has read the controller. */
    if (status == 0 && fos_touch_woke_chip()) {
        /* The touch task is not up yet (fos_touch_start runs after the
         * display), so the pin is the config's, not the driver's. */
        s_wake_pin = fos_config()->touch_pins.irq;
        strlcpy(s_wake_label, "TOUCH", sizeof(s_wake_label));
        s_wake_mask = s_wake_pin >= 0 ? 1ULL << s_wake_pin : 0;
        printf("woke from deep sleep: touch (GPIO %d)\n", s_wake_pin);
        return;
    }
    if (status == 0) return;
    s_wake_mask = status;

    fos_config_t *config = fos_config();
    int pins[FOS_GPIO_BUTTONS_MAX];
    size_t count = 0;
    button_pins(config, pins, &count);
    int index = fos_wake_button_index(pins, count, status);
    if (index < 0) {
        ESP_LOGW(TAG, "woke from deep sleep on GPIO mask 0x%llx, but no button owns it",
                 (unsigned long long)status);
        return;
    }
    s_wake_pin = config->gpio_buttons[index].pin;
    strlcpy(s_wake_label, config->gpio_buttons[index].label, sizeof(s_wake_label));
    /* The press that woke a sleeping frame clicks down at boot, the same
     * click as any press: the scene hears it only once Wi-Fi and the scene
     * are up, seconds later. The button task (started right after this)
     * follows the hold and clicks up on the release. */
    fos_buzzer_click_down();
    /* printf: INFO is compiled out, and this is the one line that explains an
     * off-schedule boot on the USB console. */
    printf("woke from deep sleep: button GPIO %d (%s)\n", s_wake_pin, s_wake_label);
}

uint64_t fos_buttons_wake_mask(void)
{
    return s_wake_mask;
}

bool fos_buttons_busy(void)
{
    if (!s_started) return false;
    for (size_t i = 0; i < FOS_GPIO_BUTTONS_MAX; i++) {
        if (s_busy[i]) return true;
    }
    return false;
}

bool fos_buttons_pending(void)
{
    return s_queue != NULL &&
           (uxQueueMessagesWaiting(s_queue) > 0 || __atomic_load_n(&s_enc_detents, __ATOMIC_RELAXED) != 0 ||
            __atomic_load_n(&s_toggle_presses, __ATOMIC_RELAXED) != 0);
}

bool fos_buttons_present(void)
{
    /* Made only when a key is configured (fos_buttons_init). */
    return s_queue != NULL;
}

bool fos_buttons_woke_by_button(int *pin, char *label, size_t label_len)
{
    if (s_wake_pin < 0) return false;
    if (pin) *pin = s_wake_pin;
    if (label && label_len) strlcpy(label, s_wake_label, label_len);
    return true;
}

esp_err_t fos_buttons_arm_wake(uint64_t *armed_mask)
{
    if (armed_mask) *armed_mask = 0;
    /* A sleep it does not go into locked keeps no lock: one a wake did not
     * take up again (its rule gone from the map) ends here. */
    if (!fos_screen_locked) s_lock_kept.magic = 0;
    fos_config_t *config = fos_config();
    int pins[FOS_GPIO_BUTTONS_MAX];
    size_t count = 0;
    button_pins(config, pins, &count);
    const bool keys_high = board_keys_high();

    /* A frame locked by keys held together sleeps as soon as the lock's
     * picture is drawn, and on a quick glass the finger is still on them
     * (the XTEINK X4 Pro's partial refresh, 1.4 s: it slept with LEFT and
     * RIGHT down, so neither was armed, and they alone wake a locked frame;
     * found 2026-12-20). Wait for them to come up, 10 s at most (a reader in
     * a pocket), as a key with a press still to deliver is waited for. */
    int64_t lock_wait_start = esp_timer_get_time();
    for (;;) {
        bool down = false;
        for (size_t i = 0; i < count && !down; i++) {
            down = pins[i] >= 0 && pins[i] < 64 && lock_wake_key(config->gpio_buttons[i].label) &&
                   gpio_get_level(pins[i]) == (keys_high ? 1 : 0);
        }
        if (!down || esp_timer_get_time() - lock_wait_start >= 10 * 1000000LL) break;
        vTaskDelay(pdMS_TO_TICKS(20));
    }
    if (esp_timer_get_time() - lock_wait_start >= 20000) {
        ESP_LOGI(TAG, "waited %lld ms for the lock's keys to come up",
                 (long long)((esp_timer_get_time() - lock_wait_start) / 1000));
    }

    /* A key held down right now would wake the chip the instant it sleeps
     * (any-low, any-high on a board whose keys read high), and keep doing so
     * for as long as the finger stays: a render-sleep-render loop on a
     * battery. Held keys sit this sleep out. And of a locked frame's keys,
     * which are the ones that unlock it (lock_wake_key: none when it is not
     * locked, or locked by no key). */
    uint64_t held = 0;
    uint64_t lock_keys = 0;
    for (size_t i = 0; i < count; i++) {
        if (pins[i] < 0 || pins[i] >= 64) continue;
        if (gpio_get_level(pins[i]) == (keys_high ? 1 : 0)) held |= 1ULL << pins[i];
        if (lock_wake_key(config->gpio_buttons[i].label)) lock_keys |= 1ULL << pins[i];
    }
    /* Pins fos_buttons_start refused are not wake sources either. */
    uint64_t valid = wake_valid_mask();
    for (size_t i = 0; i < count; i++) {
        if (pins[i] >= 0 && pins[i] < 64 && fos_config_gpio_pin_reserved(pins[i]) != NULL) {
            valid &= ~(1ULL << pins[i]);
        }
    }
    uint64_t skipped = 0;
    uint64_t mask = fos_wake_button_mask(pins, count, valid, held, &skipped);
    /* Locked by keys the frame's map names (docs/buttons.md "The screen
     * lock"): they alone wake it. A touch or another key would be a boot,
     * a join and a sleep for nothing, in a pocket over and over. Any other
     * frame, and a locked one none of whose keys can be armed (both held as
     * it goes to sleep: only its timer would end that sleep), wakes to its
     * glass too (the panel's own ext0 line; ESP_OK without one), so a frame
     * with a glass and no keys still wakes to a finger. */
    if (!fos_wake_locked_keys(&mask, lock_keys) && fos_touch_arm_wake() == ESP_OK && fos_touch_wake_pin() >= 0 &&
        armed_mask) {
        *armed_mask |= 1ULL << fos_touch_wake_pin();
    }
    if (skipped != 0) {
        ESP_LOGW(TAG, "buttons not armed for wake (not wake-capable or held): GPIO mask 0x%llx",
                 (unsigned long long)skipped);
    }
    if (mask == 0) return ESP_OK;

    esp_err_t err = ESP_ERR_NOT_SUPPORTED;
#if SOC_PM_SUPPORT_EXT1_WAKEUP
    /* The buttons rely on internal pulls (up, or down where a key reads
     * high), and those live in the RTC_PERIPH domain: keep it powered, and
     * set the RTC-side pulls so the pads stay put while the digital domain
     * is off. Straight from the IDF deep_sleep example's ext1 branch. Costs a
     * few µA of sleep current, which a single skipped wake repays. */
    esp_sleep_pd_config(ESP_PD_DOMAIN_RTC_PERIPH, ESP_PD_OPTION_ON);
    for (int pin = 0; pin < 64; pin++) {
        if ((mask & (1ULL << pin)) == 0) continue;
        if (keys_high) {
            rtc_gpio_pullup_dis((gpio_num_t)pin);
            rtc_gpio_pulldown_en((gpio_num_t)pin);
        } else {
            rtc_gpio_pulldown_dis((gpio_num_t)pin);
            rtc_gpio_pullup_en((gpio_num_t)pin);
        }
    }
#if CONFIG_IDF_TARGET_ESP32
    /* The classic ESP32's ext1 wakes on every pin low or any pin high: for
     * keys to ground, "every pin low" over two keys is both held at once. One
     * key wakes it, the first the board names that can (ext0 is the touch
     * line's, fos_touch.c). */
    uint64_t first = 0;
    for (size_t i = 0; i < count && first == 0; i++) {
        if (pins[i] >= 0 && pins[i] < 64 && (mask & (1ULL << pins[i]))) first = 1ULL << pins[i];
    }
    if (mask & ~first) {
        ESP_LOGW(TAG, "buttons not armed for wake (a classic ESP32 wakes on one key): GPIO mask 0x%llx",
                 (unsigned long long)(mask & ~first));
    }
    mask = first;
    err = esp_sleep_enable_ext1_wakeup(mask, ESP_EXT1_WAKEUP_ALL_LOW);
#else
    err = esp_sleep_enable_ext1_wakeup(mask, keys_high ? ESP_EXT1_WAKEUP_ANY_HIGH : ESP_EXT1_WAKEUP_ANY_LOW);
#endif
#elif SOC_GPIO_SUPPORT_DEEPSLEEP_WAKEUP
    /* C3: the driver sets the internal pull-ups itself
     * (ESP_SLEEP_GPIO_ENABLE_INTERNAL_RESISTORS, on by default). */
    err = esp_deep_sleep_enable_gpio_wakeup(mask, ESP_GPIO_WAKEUP_GPIO_LOW);
#endif
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "arming button wake failed: %s", esp_err_to_name(err));
        return err;
    }
    if (armed_mask) *armed_mask |= mask;
    return ESP_OK;
}
