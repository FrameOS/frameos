#include "fos_frontlight.h"

static uint16_t curve(int pct)
{
    if (pct <= 0) return 0;
    if (pct >= 100) return FOS_FRONTLIGHT_DUTY_MAX;
    /* (pct / 100)^2, rounded, and never 0 for a level that is on. */
    uint32_t duty = ((uint32_t)pct * (uint32_t)pct * FOS_FRONTLIGHT_DUTY_MAX + 5000) / 10000;
    return (uint16_t)(duty ? duty : 1);
}

void fos_frontlight_duties(int level, int warmth, uint16_t *cool, uint16_t *warm)
{
    if (level < 0) level = 0;
    if (level > 100) level = 100;
    if (warmth < 0) warmth = 0;
    if (warmth > 100) warmth = 100;
    /* Each string at the level up to the middle, then down to off at its
     * end: 0 is the cool string alone, 50 both, 100 the warm one alone. */
    int cool_share = warmth <= 50 ? 100 : (100 - warmth) * 2;
    int warm_share = warmth >= 50 ? 100 : warmth * 2;
    *cool = curve(level * cool_share / 100);
    *warm = curve(level * warm_share / 100);
}

#ifdef ESP_PLATFORM
#include "driver/gpio.h"
#include "driver/ledc.h"
#include "esp_log.h"
#include "fos_board.h"
#include "fos_config.h"

static const char *TAG = "fos_frontlight";

/* Below the buzzer's and the AMOLED backlight's (the last two). */
#define FL_MODE LEDC_LOW_SPEED_MODE
#define FL_TIMER ((ledc_timer_t)(LEDC_TIMER_MAX - 3))
#define FL_COOL ((ledc_channel_t)(LEDC_CHANNEL_MAX - 3))
#define FL_WARM ((ledc_channel_t)(LEDC_CHANNEL_MAX - 4))
/* Over what anyone hears from a coil, as the stock firmware runs it. */
#define FL_HZ 25000

static int8_t s_ready = -1; /* -1 not set up, 0 none or failed, 1 running */
static bool s_dark = false;
static int s_cool_pin = -1, s_warm_pin = -1;

bool fos_frontlight_present(void)
{
    return fos_board_frontlight(fos_config()->hardware_preset, &s_cool_pin, &s_warm_pin);
}

static bool set_up(void)
{
    if (s_ready >= 0) return s_ready == 1;
    s_ready = 0;
    if (!fos_frontlight_present()) return false;
    ledc_timer_config_t timer = {
        .speed_mode = FL_MODE,
        .duty_resolution = LEDC_TIMER_10_BIT,
        .timer_num = FL_TIMER,
        .freq_hz = FL_HZ,
        .clk_cfg = LEDC_AUTO_CLK,
    };
    esp_err_t err = ledc_timer_config(&timer);
    const int pins[2] = {s_cool_pin, s_warm_pin};
    const ledc_channel_t channels[2] = {FL_COOL, FL_WARM};
    for (int i = 0; err == ESP_OK && i < 2; i++) {
        ledc_channel_config_t channel = {
            .gpio_num = pins[i],
            .speed_mode = FL_MODE,
            .channel = channels[i],
            .timer_sel = FL_TIMER,
            .duty = 0,
            .hpoint = 0,
        };
        err = ledc_channel_config(&channel);
    }
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "frontlight PWM not started: %s", esp_err_to_name(err));
        return false;
    }
    s_ready = 1;
    return true;
}

static void put(uint16_t cool, uint16_t warm)
{
    ledc_set_duty(FL_MODE, FL_COOL, cool);
    ledc_update_duty(FL_MODE, FL_COOL);
    ledc_set_duty(FL_MODE, FL_WARM, warm);
    ledc_update_duty(FL_MODE, FL_WARM);
}

void fos_frontlight_apply(void)
{
    if (!set_up()) return;
    const fos_config_t *config = fos_config();
    uint16_t cool = 0, warm = 0;
    if (!s_dark) fos_frontlight_duties(config->frontlight, config->frontlight_warmth, &cool, &warm);
    put(cool, warm);
}

void fos_frontlight_power(bool on)
{
    s_dark = !on;
    fos_frontlight_apply();
}

void fos_frontlight_sleep(void)
{
    if (!set_up()) return;
    put(0, 0);
    ledc_stop(FL_MODE, FL_COOL, 0);
    ledc_stop(FL_MODE, FL_WARM, 0);
    /* Held low through the sleep, where the PWM no longer drives them. */
    gpio_hold_en((gpio_num_t)s_cool_pin);
    gpio_hold_en((gpio_num_t)s_warm_pin);
}
#endif
