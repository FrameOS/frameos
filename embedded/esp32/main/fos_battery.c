#include "fos_battery.h"

#include "fos_battery_filter.h"
#include "fos_buttons.h"
#include "esp_adc/adc_cali.h"
#include "esp_adc/adc_cali_scheme.h"
#include "esp_adc/adc_oneshot.h"
#include "esp_log.h"
#include "driver/gpio.h"
#include "fos_config.h"
#include "fos_gauge.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

static const char *TAG = "fos_battery";

/* How long the divider gets to charge before the first round. The Seeed
 * Battery_Monitor example waits 10 ms; the prod logs show whole bursts
 * reading a third of the truth at that figure, so the first round starts
 * later and the rounds below re-read until two agree. */
#define BATTERY_SETTLE_MS 20
/* Between rounds. Long enough that a still-charging divider has visibly
 * moved by the next round, short enough that four rounds are ~30 ms — noise
 * beside the 40-60 s render this read precedes. */
#define BATTERY_ROUND_GAP_MS 5

static bool s_present = false;
static float s_divider = 2.0f;
static int8_t s_gpio = -1;
static int8_t s_enable_gpio = -1;
/* The pin is a key's too (the PicPak's GPIO2: its one key and its divider's
 * ADC1_CH2). The ADC takes the pad's digital input and pull away, and with
 * them the key, which would read as held: every read borrows the pin from
 * the buttons (fos_buttons_lend_pin) and gives it back, as the PicPak's stock
 * firmware does (open-picpak's device.md, "Battery sense"). */
static bool s_key_pin = false;
static adc_oneshot_unit_handle_t s_adc = NULL;
static adc_channel_t s_channel;
static adc_cali_handle_t s_cali = NULL; /* NULL = fall back to linear estimate */
/* Enable → settle → sample → disable is one critical section: a second
 * caller's trailing "divider off" landing mid-sample averages zeros into a
 * full cell (read as ~1.9 V, i.e. "critical"). */
static SemaphoreHandle_t s_lock = NULL;

void fos_battery_init(int8_t gpio, float divider, int8_t enable_gpio)
{
    s_present = false;
    s_cali = NULL;
    s_adc = NULL;
    if (gpio < 0) {
        ESP_LOGI(TAG, "no battery pin configured");
        return;
    }
    /* Settings stored before the parsers refused these pins still reach
     * here: driving the divider's enable pin, or muxing the ADC, onto a flash
     * / PSRAM pad is a boot loop. Sensing off beats that. */
    const char *reserved = fos_config_gpio_pin_reserved(gpio);
    if (reserved != NULL) {
        ESP_LOGW(TAG, "battery pin GPIO %d is %s; battery sensing off", gpio, reserved);
        return;
    }
    if (enable_gpio >= 0 && (reserved = fos_config_gpio_pin_reserved(enable_gpio)) != NULL) {
        ESP_LOGW(TAG, "battery enable pin GPIO %d is %s; battery sensing off", enable_gpio, reserved);
        return;
    }
    s_divider = divider > 0.1f ? divider : 2.0f;
    s_gpio = gpio;
    s_enable_gpio = enable_gpio;
    s_key_pin = false;
    const fos_config_t *config = fos_config();
    for (size_t i = 0; i < config->gpio_button_count && !s_key_pin; i++) {
        s_key_pin = config->gpio_buttons[i].pin == gpio;
    }
    if (s_lock == NULL) s_lock = xSemaphoreCreateMutex();
    if (enable_gpio >= 0) {
        /* Off between reads, the way Seeed's Battery_Monitor example does it:
         * the divider only draws from the cell while a sample is taken. */
        gpio_reset_pin(enable_gpio);
        gpio_set_direction(enable_gpio, GPIO_MODE_OUTPUT);
        gpio_set_level(enable_gpio, 0);
    }

    adc_unit_t unit;
    adc_channel_t channel;
    if (adc_oneshot_io_to_channel(gpio, &unit, &channel) != ESP_OK) {
        ESP_LOGW(TAG, "GPIO %d is not an ADC pin; battery sensing off", gpio);
        return;
    }
    if (unit != ADC_UNIT_1) {
        /* ADC2 shares hardware with Wi-Fi and stalls while connected. */
        ESP_LOGW(TAG, "GPIO %d is on ADC2 (conflicts with Wi-Fi); use an ADC1 pin", gpio);
        return;
    }
    s_channel = channel;

    adc_oneshot_unit_init_cfg_t unit_cfg = {.unit_id = ADC_UNIT_1};
    if (adc_oneshot_new_unit(&unit_cfg, &s_adc) != ESP_OK) {
        ESP_LOGE(TAG, "adc_oneshot_new_unit failed");
        return;
    }
    adc_oneshot_chan_cfg_t chan_cfg = {
        .atten = ADC_ATTEN_DB_12, /* full-scale ~0..3.1V at the pin */
        .bitwidth = ADC_BITWIDTH_DEFAULT,
    };
    /* The channel's setup makes the pad analog (and the buttons started
     * first): a key's pin is lent for it and given back. */
    bool lent = s_key_pin && fos_buttons_lend_pin(gpio);
    esp_err_t channel_err = adc_oneshot_config_channel(s_adc, s_channel, &chan_cfg);
    if (lent) fos_buttons_return_pin(gpio);
    if (channel_err != ESP_OK) {
        ESP_LOGE(TAG, "adc_oneshot_config_channel failed");
        adc_oneshot_del_unit(s_adc);
        s_adc = NULL;
        return;
    }

#if ADC_CALI_SCHEME_CURVE_FITTING_SUPPORTED
    adc_cali_curve_fitting_config_t cali_cfg = {
        .unit_id = ADC_UNIT_1,
        .chan = s_channel,
        .atten = ADC_ATTEN_DB_12,
        .bitwidth = ADC_BITWIDTH_DEFAULT,
    };
    if (adc_cali_create_scheme_curve_fitting(&cali_cfg, &s_cali) != ESP_OK) {
        ESP_LOGW(TAG, "ADC calibration unavailable; using a rough linear estimate");
        s_cali = NULL;
    }
#endif

    s_present = true;
    ESP_LOGI(TAG, "battery sensing on GPIO %d (ADC1 ch %d, divider %.2f, cali %s, enable GPIO %d%s)",
             gpio, (int)s_channel, s_divider, s_cali ? "yes" : "no", (int)enable_gpio,
             s_key_pin ? ", a key's pin" : "");
}

/* A board whose cell has no divider but a fuel gauge (the reTerminal
 * Sticky's BQ27220, the PhotoPainter's AXP2101; fos_gauge.c) reads it from the gauge: the same two
 * numbers, the gauge's own state of charge instead of the voltage curve. */
bool fos_battery_present(void) { return s_present || fos_gauge_present(); }

/* The believed raw ADC reading with the divider switched on; -1 when no
 * sample came back. Caller holds s_lock.
 *
 * Rounds of samples rather than one long burst, reduced by
 * fos_battery_filter.c: the median within a round drops the odd near-zero
 * sample, and the highest round wins because every way this read can go
 * wrong (a divider still charging, a supply sagging under the radio, an
 * overlapping read) pulls the number down and none pushes it up. A settled
 * divider stops after two rounds, so the healthy case stays cheap. */
static int sample_raw_locked(void)
{
    /* A key's pin (s_key_pin): its input and pull off while the ADC reads,
     * which is what the channel's setup left it as, and the divider let
     * settle without the pull. */
    bool lent = s_key_pin && fos_buttons_lend_pin(s_gpio);
    if (lent) {
        gpio_set_direction((gpio_num_t)s_gpio, GPIO_MODE_DISABLE);
        gpio_set_pull_mode((gpio_num_t)s_gpio, GPIO_FLOATING);
    }
    if (s_enable_gpio >= 0) {
        /* Seeed: enable, wait for the divider to settle, read. */
        gpio_set_level(s_enable_gpio, 1);
    }
    if (s_enable_gpio >= 0 || lent) vTaskDelay(pdMS_TO_TICKS(BATTERY_SETTLE_MS));

    fos_battery_burst_t burst;
    fos_battery_burst_reset(&burst);
    for (int round = 0; round < FOS_BATTERY_MAX_ROUNDS; round++) {
        if (round > 0) vTaskDelay(pdMS_TO_TICKS(BATTERY_ROUND_GAP_MS));
        int scratch[FOS_BATTERY_ROUND_SAMPLES];
        int samples = 0;
        for (int i = 0; i < FOS_BATTERY_ROUND_SAMPLES; i++) {
            int raw = 0;
            if (adc_oneshot_read(s_adc, s_channel, &raw) == ESP_OK) {
                scratch[samples++] = raw;
            }
        }
        if (fos_battery_burst_add(&burst, fos_battery_median(scratch, samples))) break;
    }

    if (s_enable_gpio >= 0) gpio_set_level(s_enable_gpio, 0);
    if (lent) fos_buttons_return_pin(s_gpio);
    return fos_battery_burst_value(&burst);
}

static int millivolts_from_raw(int raw)
{
    if (raw < 0) return 0;
    int pin_mv;
    if (s_cali) {
        if (adc_cali_raw_to_voltage(s_cali, raw, &pin_mv) != ESP_OK) return 0;
    } else {
        /* No calibration: assume the default 12-bit / 3.1V full scale. */
        pin_mv = (int)((float)raw * 3100.0f / 4095.0f);
    }
    return (int)((float)pin_mv * s_divider);
}

static int percent_from_millivolts(int mv)
{
    if (mv <= 0) return -1;
    /* Coarse Li-ion discharge curve (resting voltage → state of charge). */
    static const struct { int mv; int pct; } CURVE[] = {
        {4200, 100}, {4100, 90}, {4000, 80}, {3900, 70}, {3800, 60},
        {3700, 50}, {3600, 35}, {3500, 20}, {3400, 10}, {3300, 5}, {3000, 0},
    };
    const int n = sizeof(CURVE) / sizeof(CURVE[0]);
    if (mv >= CURVE[0].mv) return 100;
    if (mv <= CURVE[n - 1].mv) return 0;
    for (int i = 0; i < n - 1; i++) {
        if (mv <= CURVE[i].mv && mv > CURVE[i + 1].mv) {
            int span_mv = CURVE[i].mv - CURVE[i + 1].mv;
            int span_pct = CURVE[i].pct - CURVE[i + 1].pct;
            return CURVE[i + 1].pct + (mv - CURVE[i + 1].mv) * span_pct / span_mv;
        }
    }
    return -1;
}

void fos_battery_read(int *millivolts, int *percent)
{
    int mv = 0;
    if (!s_present && fos_gauge_present()) {
        fos_gauge_status_t gauge;
        if (fos_gauge_read(&gauge) == ESP_OK && gauge.present) {
            if (millivolts) *millivolts = gauge.mv;
            if (percent) *percent = gauge.pct;
            return;
        }
    }
    if (s_present && s_adc) {
        bool locked = s_lock != NULL && xSemaphoreTake(s_lock, portMAX_DELAY) == pdTRUE;
        mv = millivolts_from_raw(sample_raw_locked());
        if (locked) xSemaphoreGive(s_lock);
    }
    if (millivolts) *millivolts = mv;
    if (percent) *percent = percent_from_millivolts(mv);
}

int fos_battery_percent_for(int millivolts)
{
    return percent_from_millivolts(millivolts);
}

int fos_battery_millivolts(void)
{
    int mv = 0;
    fos_battery_read(&mv, NULL);
    return mv;
}

int fos_battery_percent(void)
{
    int pct = -1;
    fos_battery_read(NULL, &pct);
    return pct;
}
