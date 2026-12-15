#include "fos_frontlight.h"

uint16_t fos_frontlight_duty(int level, int warmth, int warm)
{
    /* How far the warmth leans toward this string's end. */
    int toward = warm ? warmth : 100 - warmth;
    if (level <= 0 || toward <= 0) return 0;
    int pct = toward >= 50 ? level : level * toward / 50;
    if (pct <= 0) return 0;
    if (pct >= 100) return FOS_FRONTLIGHT_DUTY_MAX;
    /* (pct / 100)^2, rounded, and never 0 for a level that is on. */
    uint32_t duty = ((uint32_t)pct * (uint32_t)pct * FOS_FRONTLIGHT_DUTY_MAX + 5000) / 10000;
    return (uint16_t)(duty ? duty : 1);
}

uint8_t fos_frontlight_toggled(uint8_t level, uint8_t last)
{
    return level ? 0 : last ? last : 50;
}

#ifdef ESP_PLATFORM
#include "driver/gpio.h"
#include "driver/ledc.h"
#include "esp_log.h"
#include "fos_board.h"
#include "fos_buttons.h"
#include "fos_config.h"

/* Below the buzzer's and the AMOLED backlight's (the last two): a channel a
 * string, the cool one's first. */
#define FL_MODE LEDC_LOW_SPEED_MODE
#define FL_TIMER ((ledc_timer_t)(LEDC_TIMER_MAX - 3))
#define FL_CHANNEL(i) ((ledc_channel_t)(LEDC_CHANNEL_MAX - 3 - (i)))
/* Over what anyone hears from a coil, as the stock firmware runs it. */
#define FL_HZ 25000

static int8_t s_ready = -1; /* -1 not set up, 0 none or failed, 1 running */
static bool s_dark = false;

static const fos_board_extras_t *lamp(void)
{
    const fos_board_extras_t *board = fos_board_extras(fos_config()->hardware_preset);
    return board && board->light[0] >= 0 ? board : NULL;
}

bool fos_frontlight_present(void)
{
    return lamp() != NULL;
}

static bool set_up(void)
{
    if (s_ready >= 0) return s_ready == 1;
    s_ready = 0;
    const fos_board_extras_t *board = lamp();
    if (!board) return false;
    ledc_timer_config_t timer = {
        .speed_mode = FL_MODE,
        .duty_resolution = LEDC_TIMER_10_BIT,
        .timer_num = FL_TIMER,
        .freq_hz = FL_HZ,
        .clk_cfg = LEDC_AUTO_CLK,
    };
    esp_err_t err = ledc_timer_config(&timer);
    for (int i = 0; err == ESP_OK && i < 2; i++) {
        /* Held low through a deep sleep (fos_frontlight_sleep). */
        gpio_hold_dis((gpio_num_t)board->light[i]);
        ledc_channel_config_t channel = {
            .gpio_num = board->light[i],
            .speed_mode = FL_MODE,
            .channel = FL_CHANNEL(i),
            .timer_sel = FL_TIMER,
        };
        err = ledc_channel_config(&channel);
    }
    if (err != ESP_OK) {
        ESP_LOGW("fos_frontlight", "PWM not started: %s", esp_err_to_name(err));
        return false;
    }
    s_ready = 1;
    return true;
}

void fos_frontlight_apply(void)
{
    if (!set_up()) return;
    fos_config_t *config = fos_config();
    if (config->frontlight) config->frontlight_last = config->frontlight;
    int level = s_dark || fos_screen_locked ? 0 : config->frontlight;
    for (int i = 0; i < 2; i++) {
        ledc_set_duty(FL_MODE, FL_CHANNEL(i), fos_frontlight_duty(level, config->frontlight_warmth, i));
        ledc_update_duty(FL_MODE, FL_CHANNEL(i));
    }
}

unsigned fos_frontlight_driven(int warm)
{
    return s_ready == 1 ? ledc_get_duty(FL_MODE, FL_CHANNEL(warm)) : 0;
}

int fos_frontlight_toggle(void)
{
    if (!fos_frontlight_present()) return -1;
    fos_config_t *config = fos_config();
    config->frontlight = fos_frontlight_toggled(config->frontlight, config->frontlight_last);
    fos_frontlight_apply();
    fos_config_save();
    return config->frontlight;
}

void fos_frontlight_power(bool on)
{
    s_dark = !on;
    fos_frontlight_apply();
}

void fos_frontlight_sleep(void)
{
    if (!set_up()) return;
    const fos_board_extras_t *board = lamp();
    for (int i = 0; i < 2; i++) {
        ledc_stop(FL_MODE, FL_CHANNEL(i), 0);
        /* Held low through the sleep, where the PWM no longer drives them. */
        gpio_hold_en((gpio_num_t)board->light[i]);
    }
}
#endif
