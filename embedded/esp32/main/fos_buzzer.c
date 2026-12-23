#include "fos_buzzer.h"

#include <stdbool.h>
#include <stdio.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#include "driver/gpio.h"
#include "driver/ledc.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "soc/soc.h"

#include "fos_board.h"
#include "fos_codec.h"
#include "fos_config.h"
#include "fos_restart.h"
#include "fos_led.h"
#include "fos_tone.h"
#include "fos_volume.h"

/* The last LEDC timer and channel (the C3 has six channels, the S3 eight), so
 * a user counting from 0 does not land on the buzzer; a backlit LCD's PWM
 * takes the ones before them (lcd_qspi_amoled.c). */
#define BUZZER_MODE LEDC_LOW_SPEED_MODE
#define BUZZER_TIMER ((ledc_timer_t)(LEDC_TIMER_MAX - 1))
#define BUZZER_CHANNEL ((ledc_channel_t)(LEDC_CHANNEL_MAX - 1))
/* 12 bits: on the 80 MHz APB clock the divider (1 … 1023, 8 fractional
 * bits) then reaches 20 Hz … 19.5 kHz, which covers the refused press's
 * 70 Hz up click and the contract's 10 kHz ceiling on one clock. At 10 bits
 * anything under 77 Hz fails ledc_set_freq and the click keeps the previous
 * pitch. */
#define BUZZER_RESOLUTION LEDC_TIMER_12_BIT
#define BUZZER_HALF_DUTY (1u << (BUZZER_RESOLUTION - 1))

/* The LEDC timer's first frequency; every tone sets its own. */
#define TIMER_START_HZ 2000
/* The press: a click on the way down at the press pitch and one on the way
 * up at 0.7 of it, 14 ms each. Picked by ear against the alternatives
 * (pulses, sweeps, tunes) for being clear at a tap and not a drone at a
 * one-second hold. */
#define CLICK_MS 14
#define CLICK_UP_NUM 7
#define CLICK_UP_DEN 10
/* A refused press: the same pair from a 100 Hz base, so it reads as "no"
 * next to the press's "yes" whatever pitch the frame is set to. */
#define REJECT_DOWN_HZ 100
#define REJECT_UP_HZ (REJECT_DOWN_HZ * CLICK_UP_NUM / CLICK_UP_DEN)
/* The second down of a double press: the down click at 1.5 of the press
 * pitch, so the two taps are heard as one double press. */
#define DOUBLE_DOWN_NUM 3
#define DOUBLE_DOWN_DEN 2
/* The third down of a triple press: an octave over the press pitch, the
 * next step up from the double's. */
#define TRIPLE_DOWN_NUM 2
#define TRIPLE_DOWN_DEN 1
/* A key held to its long press, once: a short note at the press pitch
 * falling to a longer one an octave down, a "dun" that says the long press
 * came. */
#define LONG_HEAD_MS 8
#define LONG_TAIL_MS 20

/* A load being waited for: a chirp and a lower one close together, then a long
 * rest. Below the press pitch, where a piezo is far quieter than at its
 * resonance, and short. */
#define LOADING_DELAY_US (1500 * 1000)
#define LOADING_PERIOD_US (1300 * 1000)
#define LOADING_ROUNDS 15 /* 20 seconds */
#define LOADING_TAP_MS 8
#define LOADING_GAP_MS 90

static SemaphoreHandle_t s_lock = NULL;
static esp_timer_handle_t s_stop_timer = NULL;
static int64_t s_note_end_us = 0; /* when the note sounding now is over */
static esp_timer_handle_t s_loading_timer = NULL;
static volatile uint8_t s_loading_rounds = 0; /* left to play, 0: not loading */
static bool s_timer_ready = false;
static uint32_t s_freq_hz = 0;
static int s_pin = -1;         /* the pin the channel drives, -1 = none */
static int s_refused_pin = -1; /* said why once; quiet until the pin changes */
/* The sequence sounding now: the stop timer steps through it. */
static fos_buzzer_note_t s_notes[FOS_BUZZER_NOTES_MAX];
static size_t s_note_count = 0;
static size_t s_note_next = 0;
/* fos_buzzer_lend: a sound has the PWM, and this hears the notes. */
static void (*s_lent)(uint32_t freq_hz) = NULL;

/* The board's vibration motor (fos_board_extras' motor_pin): on with every
 * note that sounds, whatever the volume (a muted watch still ticks, as a
 * phone in silent mode vibrates), off at a rest and after the last note. A
 * coin motor hardly turns in a click's 14 ms, so a pulse runs MOTOR_MIN_MS at
 * least; a long note is one buzz of MOTOR_MAX_MS, not a drone. Its own timer
 * ends a pulse; everything about it runs under s_lock. */
#define MOTOR_MIN_MS 30
#define MOTOR_MAX_MS 600
static int s_motor_pin = -1;
static bool s_motor_on = false;
static int64_t s_motor_on_us = 0;
/* When the pulse running ends: a stop that waited on s_lock while a new pulse
 * started finds it later than now and leaves that one running. */
static int64_t s_motor_until_us = 0;
static esp_timer_handle_t s_motor_timer = NULL;

static void motor_set_locked(bool on)
{
    gpio_set_level((gpio_num_t)s_motor_pin, on ? 1 : 0);
    s_motor_on = on;
    if (on) s_motor_on_us = esp_timer_get_time();
}

/* A note starts (freq_hz 0: a rest, or the end of the notes). Under s_lock. */
static void motor_note_locked(uint32_t freq_hz, uint32_t duration_ms)
{
    if (s_motor_pin < 0 || !s_motor_timer) return;
    if (freq_hz != 0) {
        uint32_t run = duration_ms < MOTOR_MIN_MS ? MOTOR_MIN_MS : duration_ms > MOTOR_MAX_MS ? MOTOR_MAX_MS : duration_ms;
        esp_timer_stop(s_motor_timer);
        motor_set_locked(true);
        s_motor_until_us = s_motor_on_us + (int64_t)run * 1000;
        esp_timer_start_once(s_motor_timer, (uint64_t)run * 1000);
    } else if (s_motor_on && esp_timer_get_time() - s_motor_on_us >= (int64_t)MOTOR_MIN_MS * 1000) {
        /* Shorter than that, the pulse's own timer stops it. */
        esp_timer_stop(s_motor_timer);
        motor_set_locked(false);
    }
}

static void motor_stop(void *arg)
{
    (void)arg;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_motor_on && esp_timer_get_time() >= s_motor_until_us - 1000) motor_set_locked(false);
    xSemaphoreGive(s_lock);
}

static void motor_init(void)
{
    const fos_board_extras_t *board = fos_board_extras(fos_config()->hardware_preset);
    int pin = board ? board->motor_pin : -1;
    if (pin < 0) return;
    const esp_timer_create_args_t args = {
        .callback = motor_stop,
        .name = "fos_motor",
    };
    if (esp_timer_create(&args, &s_motor_timer) != ESP_OK) return;
    gpio_reset_pin((gpio_num_t)pin);
    gpio_set_direction((gpio_num_t)pin, GPIO_MODE_OUTPUT);
    gpio_set_level((gpio_num_t)pin, 0);
    s_motor_pin = pin;
}

/* A pin the chip reserves or the board already uses for something else: a
 * PWM on a button's pull-up or the panel's SPI lines would break the thing it
 * shares with. The setters only check the reserved pads; this catches the
 * rest. */
static bool pin_in_use(const fos_config_t *config, int pin)
{
    if (fos_config_gpio_pin_reserved(pin) != NULL) return true;
    const fos_pins_t *p = &config->pins;
    if (pin == p->rst || pin == p->dc || pin == p->cs || pin == p->cs2 || pin == p->busy ||
        pin == p->sck || pin == p->mosi || pin == p->pwr || pin == config->battery_pin ||
        pin == config->battery_enable_pin) {
        return true;
    }
    for (size_t i = 0; i < config->gpio_button_count; i++) {
        if (config->gpio_buttons[i].pin == pin) return true;
    }
    if (config->assets_sd.enabled &&
        (pin == config->assets_sd.cs || pin == config->assets_sd.sck ||
         pin == config->assets_sd.miso || pin == config->assets_sd.mosi ||
         pin == config->assets_sd.pwr || pin == config->assets_sd.det)) {
        return true;
    }
    if (pin == config->led_pin) return true;
    if (pin == config->mic_pins.clk || pin == config->mic_pins.data || pin == config->mic_pins.pwr) return true;
    for (size_t i = 0; i < config->i2c_bus_count; i++) {
        if (pin == config->i2c_buses[i].sda || pin == config->i2c_buses[i].scl) return true;
    }
    return false;
}

/* The buzzer's timer. */
static bool set_timer(ledc_timer_bit_t bits, uint32_t freq_hz)
{
    ledc_timer_config_t timer = {
        .speed_mode = BUZZER_MODE,
        .duty_resolution = bits,
        .timer_num = BUZZER_TIMER,
        .freq_hz = freq_hz,
        .clk_cfg = LEDC_AUTO_CLK,
    };
    return ledc_timer_config(&timer) == ESP_OK;
}

/* Point the channel at `pin`, letting go of the previous one. Under s_lock.
 * True when there is a buzzer to drive. */
static bool attach(int pin)
{
    if (pin == s_pin) return s_pin >= 0;
    if (s_pin >= 0) {
        ledc_stop(BUZZER_MODE, BUZZER_CHANNEL, 0);
        gpio_reset_pin((gpio_num_t)s_pin);
        s_pin = -1;
    }
    if (pin < 0) {
        s_refused_pin = -1;
        return false;
    }

    if (pin_in_use(fos_config(), pin)) {
        if (s_refused_pin != pin) {
            s_refused_pin = pin;
            /* printf: INFO and WARN-only builds alike show it on the console. */
            printf("buzzer: GPIO %d is in use, not driving it\n", pin);
        }
        return false;
    }

    if (!s_timer_ready) {
        if (!set_timer(BUZZER_RESOLUTION, TIMER_START_HZ)) return false;
        s_timer_ready = true;
        s_freq_hz = TIMER_START_HZ;
    }
    ledc_channel_config_t channel = {
        .gpio_num = pin,
        .speed_mode = BUZZER_MODE,
        .channel = BUZZER_CHANNEL,
        .intr_type = LEDC_INTR_DISABLE,
        .timer_sel = BUZZER_TIMER,
        .duty = 0,
        .hpoint = 0,
    };
    if (ledc_channel_config(&channel) != ESP_OK) return false;
    /* Idle low between tones: no DC through the transducer. */
    ledc_stop(BUZZER_MODE, BUZZER_CHANNEL, 0);
    s_pin = pin;
    s_refused_pin = -1;
    return true;
}

/* Sound one note (a rest stops the output) and arm the timer for its end.
 * Caller holds s_lock and has attached the pin. */
static void start_note_locked(const fos_buzzer_note_t *note)
{
    /* The status LED follows every note (fos_led.h): lit while one sounds,
     * dark for a rest — with the buzzer, or instead of it. */
    fos_led_set(note->freq_hz != 0);
    /* A board with a speaker instead of a buzzer (the Waveshare codec
     * boards, fos_codec.c) plays the same note there. */
    fos_codec_tone(note->freq_hz);
    motor_note_locked(note->freq_hz, note->duration_ms);
    if (s_lent) {
        s_lent(note->freq_hz);
    } else if (s_pin >= 0) {
        /* The frame's volume and mute (docs/audio.md), read at every note: a
         * piezo has no sample to scale, so the duty is the one whose
         * fundamental has the volume's gain, half (the loudest) at 100. */
        const fos_config_t *config = fos_config();
        const fos_volume_t level = {config->volume, config->muted};
        const uint32_t duty = fos_volume_duty(level, BUZZER_HALF_DUTY);
        if (note->freq_hz == 0 || duty == 0) {
            ledc_stop(BUZZER_MODE, BUZZER_CHANNEL, 0);
        } else {
            if (note->freq_hz != s_freq_hz && ledc_set_freq(BUZZER_MODE, BUZZER_TIMER, note->freq_hz) == ESP_OK) {
                s_freq_hz = note->freq_hz;
            }
            ledc_set_duty(BUZZER_MODE, BUZZER_CHANNEL, duty);
            ledc_update_duty(BUZZER_MODE, BUZZER_CHANNEL);
        }
    }
    s_note_end_us = esp_timer_get_time() + (int64_t)note->duration_ms * 1000;
    esp_timer_start_once(s_stop_timer, (uint64_t)note->duration_ms * 1000);
}

/* Quiet and dark: the end of a sequence. Under s_lock. */
static void stop_all_locked(void)
{
    if (s_lent) s_lent(0);
    else if (s_pin >= 0) ledc_stop(BUZZER_MODE, BUZZER_CHANNEL, 0);
    fos_codec_tone(0);
    motor_note_locked(0, 0);
    fos_led_set(false);
    s_note_count = s_note_next = 0;
}

static void stop_tone(void *arg)
{
    (void)arg;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    /* A new sound restarted the timer while this callback waited for the
     * lock, and it is not over yet. Not esp_timer_is_active: on IDF 6 a
     * timer is active while its own callback runs, and no note ended (the
     * ESP-Mosaico's speaker, 2026-12-03). */
    if (esp_timer_get_time() >= s_note_end_us) {
        if (s_note_next < s_note_count) {
            start_note_locked(&s_notes[s_note_next++]);
        } else {
            stop_all_locked();
        }
    }
    xSemaphoreGive(s_lock);
}

static void loading_tap(void *arg);

/* On the way down from esp_restart (a reboot, an update): a tone sounding
 * then would go on through the restart. No lock: nothing else runs. */
static void quiet_for_restart(void)
{
    if (s_pin >= 0) ledc_stop(BUZZER_MODE, BUZZER_CHANNEL, 0);
    if (s_motor_pin >= 0) gpio_set_level((gpio_num_t)s_motor_pin, 0);
}

void fos_buzzer_init(void)
{
    if (s_lock) return;
    /* A software reset (a panic, esp_restart) resets the CPUs and not the
     * LEDC or the GPIO matrix: a tone that was sounding when the chip went
     * down went on sounding through the boot, until the next click took the
     * pin (a reTerminal Sticky that panicked mid-click shrieked through
     * "Starting...", 2026-11-23). Take the pin now, first thing in app_main,
     * idle low; the first click later finds it ready, on any task. */
    attach(fos_config()->buzzer_pin);
    fos_on_restart(quiet_for_restart);
    s_lock = xSemaphoreCreateMutex();
    const esp_timer_create_args_t args = {
        .callback = stop_tone,
        .name = "fos_buzzer",
    };
    if (!s_lock || esp_timer_create(&args, &s_stop_timer) != ESP_OK) {
        if (s_lock) vSemaphoreDelete(s_lock);
        s_lock = NULL;
        s_stop_timer = NULL;
        return;
    }
    const esp_timer_create_args_t loading_args = {
        .callback = loading_tap,
        .name = "fos_loading",
    };
    if (esp_timer_create(&loading_args, &s_loading_timer) != ESP_OK) s_loading_timer = NULL;
    motor_init();
}

void fos_buzzer_play(const fos_buzzer_note_t *notes, size_t count)
{
    if (!s_lock || !notes || count == 0) return;
    if (count > FOS_BUZZER_NOTES_MAX) count = FOS_BUZZER_NOTES_MAX;
    int pin = fos_config()->buzzer_pin;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    /* The sequence runs for the buzzer, for the speaker that stands in for
     * one, for the LED or the motor that follow it, or for all; with none
     * there is nothing to time. */
    bool buzzer = attach(pin);
    if (buzzer || fos_codec_has_speaker() || fos_led_present() || s_motor_pin >= 0) {
        esp_timer_stop(s_stop_timer); /* a sound already playing: start over */
        s_note_count = 0;
        for (size_t i = 0; i < count; i++) {
            if (notes[i].duration_ms == 0) continue;
            s_notes[s_note_count++] = notes[i];
        }
        s_note_next = 0;
        if (s_note_count > 0) start_note_locked(&s_notes[s_note_next++]);
        else stop_all_locked();
    }
    xSemaphoreGive(s_lock);
}

bool fos_buzzer_plays(void)
{
    const fos_config_t *config = fos_config();
    return config->buzzer_pin >= 0 && fos_board_buzzer_plays(config->hardware_preset) && !fos_codec_has_speaker();
}

bool fos_buzzer_lend(unsigned bits, void (*tone)(uint32_t freq_hz), int *channel)
{
    if (!s_lock || !tone) return false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool lent = false;
    if (!s_lent && attach(fos_config()->buzzer_pin)) {
        esp_timer_stop(s_stop_timer);
        stop_all_locked();
        lent = set_timer((ledc_timer_bit_t)bits, APB_CLK_FREQ >> bits);
        if (lent) {
            /* The driver starts the channel once; the borrower then changes
             * its duty alone. */
            ledc_set_duty(BUZZER_MODE, BUZZER_CHANNEL, 0);
            ledc_update_duty(BUZZER_MODE, BUZZER_CHANNEL);
            *channel = BUZZER_CHANNEL;
            s_lent = tone;
        } else {
            set_timer(BUZZER_RESOLUTION, s_freq_hz);
        }
    }
    xSemaphoreGive(s_lock);
    return lent;
}

void fos_buzzer_take_back(void)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_lent) {
        s_lent(0);
        s_lent = NULL;
        if (s_pin >= 0) ledc_stop(BUZZER_MODE, BUZZER_CHANNEL, 0);
        set_timer(BUZZER_RESOLUTION, s_freq_hz);
    }
    xSemaphoreGive(s_lock);
}

bool fos_buzzer_scene_tone(const char *notes)
{
    fos_buzzer_note_t parsed[FOS_BUZZER_NOTES_MAX];
    size_t count = fos_tone_parse(notes, parsed, FOS_BUZZER_NOTES_MAX);
    if (count > 0) fos_buzzer_play(parsed, count);
    return fos_buzzer_sounds();
}

void fos_buzzer_wait_quiet(uint32_t max_ms)
{
    if (!s_lock) return;
    for (uint32_t waited = 0; waited < max_ms; waited += 20) {
        /* s_note_count goes to 0 when the last note's timer runs out. */
        if (s_note_count == 0 && !esp_timer_is_active(s_stop_timer)) return;
        vTaskDelay(pdMS_TO_TICKS(20));
    }
}

void fos_buzzer_tone(uint32_t freq_hz, uint32_t duration_ms)
{
    if (freq_hz == 0 || duration_ms == 0) return;
    const fos_buzzer_note_t note = {freq_hz, duration_ms};
    fos_buzzer_play(&note, 1);
}

/* The configured pitch, kept inside the contract's bounds whatever NVS held. */
static uint32_t tone_hz(void)
{
    uint32_t hz = fos_config()->buzzer_tone_hz;
    if (hz < FOS_BUZZER_TONE_HZ_MIN || hz > FOS_BUZZER_TONE_HZ_MAX) return TIMER_START_HZ;
    return hz;
}

bool fos_buzzer_sounds(void)
{
    return fos_config()->buzzer_pin >= 0 || fos_codec_has_speaker() || fos_led_present() || s_motor_pin >= 0;
}

/* The one gate of Tap and click sounds (fos_config.h): every press sound
 * (the click family: click_down, click_up, double_down, long_press,
 * triple_down, reject_down, reject_up, and any new one) and the
 * loading chirp begin with `if (!clicks_heard()) return;`. The voice chat's
 * cues and the tones of the console do not. */
static bool clicks_heard(void)
{
    return fos_click_sounds_audible(fos_config()->click_sounds);
}

void fos_buzzer_click_down(void)
{
    if (!clicks_heard()) return;
    fos_buzzer_tone(tone_hz(), CLICK_MS);
}

void fos_buzzer_click_up(void)
{
    if (!clicks_heard()) return;
    fos_buzzer_tone(tone_hz() * CLICK_UP_NUM / CLICK_UP_DEN, CLICK_MS);
}

/* A multiple of the press pitch, inside what the LEDC timer and the contract
 * allow. */
static uint32_t scaled_hz(uint32_t num, uint32_t den)
{
    uint32_t hz = tone_hz() * num / den;
    if (hz < FOS_BUZZER_TONE_HZ_MIN) return FOS_BUZZER_TONE_HZ_MIN;
    if (hz > FOS_BUZZER_TONE_HZ_MAX) return FOS_BUZZER_TONE_HZ_MAX;
    return hz;
}

void fos_buzzer_triple_down(void)
{
    if (!clicks_heard()) return;
    fos_buzzer_tone(scaled_hz(TRIPLE_DOWN_NUM, TRIPLE_DOWN_DEN), CLICK_MS);
}

void fos_buzzer_double_down(void)
{
    if (!clicks_heard()) return;
    fos_buzzer_tone(scaled_hz(DOUBLE_DOWN_NUM, DOUBLE_DOWN_DEN), CLICK_MS);
}

void fos_buzzer_swipe(bool rising)
{
    if (!clicks_heard()) return;
    /* 0.7, 0.85, 1 and 1.25 of the press pitch: the release click's, the
     * press's, and past it. */
    static const uint8_t steps[4][2] = {{7, 10}, {17, 20}, {1, 1}, {5, 4}};
    fos_buzzer_note_t notes[4];
    for (int i = 0; i < 4; i++) {
        int step = rising ? i : 3 - i;
        notes[i].freq_hz = scaled_hz(steps[step][0], steps[step][1]);
        notes[i].duration_ms = CLICK_MS;
    }
    fos_buzzer_play(notes, 4);
}

void fos_buzzer_long_press(void)
{
    if (!clicks_heard()) return;
    const fos_buzzer_note_t notes[] = {
        {tone_hz(), LONG_HEAD_MS},
        {scaled_hz(1, 2), LONG_TAIL_MS},
    };
    fos_buzzer_play(notes, sizeof(notes) / sizeof(notes[0]));
}


static void loading_tap(void *arg)
{
    (void)arg;
    if (s_loading_rounds == 0) return;
    if (--s_loading_rounds > 0) esp_timer_start_once(s_loading_timer, LOADING_PERIOD_US);
    if (s_note_count != 0) return; /* a press's click goes first */
    const fos_buzzer_note_t taps[] = {
        {scaled_hz(3, 4), LOADING_TAP_MS},
        {0, LOADING_GAP_MS},
        {scaled_hz(1, 2), LOADING_TAP_MS},
    };
    fos_buzzer_play(taps, sizeof(taps) / sizeof(taps[0]));
}

void fos_buzzer_loading_begin(void)
{
    if (!clicks_heard()) return;
    if (!s_loading_timer || s_loading_rounds != 0) return;
    s_loading_rounds = LOADING_ROUNDS;
    esp_timer_stop(s_loading_timer);
    esp_timer_start_once(s_loading_timer, LOADING_DELAY_US);
}

void fos_buzzer_loading_end(void)
{
    if (!s_loading_timer) return;
    s_loading_rounds = 0;
    esp_timer_stop(s_loading_timer);
}

/* The voice chat's sounds (docs/voice-chat.md). Arpeggios, not chords: the
 * LEDC channel plays one pitch at a time, so "sparkle" is a quick run up
 * the scale ending on a held top note. Fifths and octaves of the press
 * pitch, so they sit with the clicks whatever a frame is tuned to. */
void fos_buzzer_voice_listening(void)
{
    const fos_buzzer_note_t notes[] = {
        {tone_hz(), 40},
        {scaled_hz(5, 4), 40},
        {scaled_hz(3, 2), 40},
        {scaled_hz(2, 1), 50},
        {0, 15},
        {scaled_hz(3, 1), 120},
    };
    fos_buzzer_play(notes, sizeof(notes) / sizeof(notes[0]));
}

void fos_buzzer_voice_sent(void)
{
    const fos_buzzer_note_t notes[] = {
        {scaled_hz(3, 2), 35},
        {scaled_hz(2, 1), 60},
    };
    fos_buzzer_play(notes, sizeof(notes) / sizeof(notes[0]));
}

void fos_buzzer_voice_tick(bool thinking)
{
    /* The quietest things the piezo says. Uploading: a 5 ms tick an octave
     * up. Thinking: a low bop, an octave down for 20 ms — a piezo is far
     * quieter there than at its resonance, which is what a wait should
     * sound like (the fifth-up chirp this was first was "way too loud"). */
    if (thinking) fos_buzzer_tone(scaled_hz(1, 2), 20);
    else fos_buzzer_tone(scaled_hz(2, 1), 5);
}

void fos_buzzer_voice_ok(void)
{
    const fos_buzzer_note_t notes[] = {
        {tone_hz(), 50},
        {scaled_hz(3, 2), 50},
        {scaled_hz(2, 1), 110},
    };
    fos_buzzer_play(notes, sizeof(notes) / sizeof(notes[0]));
}

void fos_buzzer_voice_said(void)
{
    const fos_buzzer_note_t notes[] = {
        {tone_hz(), 50},
        {scaled_hz(3, 2), 90},
    };
    fos_buzzer_play(notes, sizeof(notes) / sizeof(notes[0]));
}

void fos_buzzer_voice_nothing(void)
{
    fos_buzzer_tone(scaled_hz(1, 2), 160);
}

void fos_buzzer_voice_error(void)
{
    const fos_buzzer_note_t notes[] = {
        {scaled_hz(3, 8), 120},
        {0, 40},
        {scaled_hz(3, 8), 160},
    };
    fos_buzzer_play(notes, sizeof(notes) / sizeof(notes[0]));
}

void fos_buzzer_reject_down(void)
{
    if (!clicks_heard()) return;
    fos_buzzer_tone(REJECT_DOWN_HZ, CLICK_MS);
}

void fos_buzzer_reject_up(void)
{
    if (!clicks_heard()) return;
    fos_buzzer_tone(REJECT_UP_HZ, CLICK_MS);
}
