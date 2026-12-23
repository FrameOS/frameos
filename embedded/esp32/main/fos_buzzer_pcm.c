#include "fos_buzzer_pcm.h"

#include "sdkconfig.h"

#if !CONFIG_IDF_TARGET_ESP32S3

bool fos_buzzer_pcm_begin(uint32_t rate, void (*tone)(uint32_t freq_hz))
{
    (void)rate;
    (void)tone;
    return false;
}
uint16_t *fos_buzzer_pcm_next(void) { return 0; }
void fos_buzzer_pcm_filled(void) {}
uint32_t fos_buzzer_pcm_late(void) { return 0; }
void fos_buzzer_pcm_end(void) {}

#else

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_intr_alloc.h"
#include "esp_private/periph_ctrl.h"
#include "hal/ledc_ll.h"
#include "hal/timer_ll.h"
#include "soc/interrupts.h"
#include "soc/soc.h"

#include "fos_buzzer.h"
#include "fos_piezo.h"

/* Timer 0 of group 1, on its registers: ESP-IDF's driver is 2.7 KB of flash
 * and nothing else in the image has it (the group's watchdog is another
 * part of it). 40 MHz: a 44.1 kHz sound's 22050 a second are 0.003 % off. */
#define GROUP 1
#define TIMER 0
#define TIMER_HZ 40000000u

static uint16_t *s_buf = NULL;
static intr_handle_t s_intr = NULL;
static int s_channel = 0;
static volatile uint32_t s_filled = 0, s_played = 0; /* buffers */
static uint32_t s_at = 0;                            /* in the buffer playing */
static volatile uint32_t s_late = 0;
static bool s_dry = false;
static volatile bool s_ending = false;
static volatile uint32_t s_duty = 0;

static void IRAM_ATTR on_sample(void *arg)
{
    (void)arg;
    timer_ll_clear_intr_status(&TIMERG1, TIMER_LL_EVENT_ALARM(TIMER));
    timer_ll_enable_alarm(&TIMERG1, TIMER, true);
    uint32_t duty = s_duty;
    if (s_ending) {
        duty = duty > 4 ? duty - 4 : 0;
    } else if (s_played == s_filled) {
        if (!s_dry && s_played > 0) s_late = s_late + 1;
        s_dry = true;
        return;
    } else {
        s_dry = false;
        duty = s_buf[(s_played % FOS_BUZZER_PCM_BUFS) * FOS_BUZZER_PCM_SAMPLES + s_at];
        if (++s_at == FOS_BUZZER_PCM_SAMPLES) {
            s_at = 0;
            s_played = s_played + 1;
        }
    }
    if (duty == s_duty) return;
    s_duty = duty;
    ledc_ll_set_duty_int_part(&LEDC, LEDC_LOW_SPEED_MODE, (ledc_channel_t)s_channel, duty);
    ledc_ll_set_duty_start(&LEDC, LEDC_LOW_SPEED_MODE, (ledc_channel_t)s_channel);
    ledc_ll_ls_channel_update(&LEDC, LEDC_LOW_SPEED_MODE, (ledc_channel_t)s_channel);
}

bool fos_buzzer_pcm_begin(uint32_t rate, void (*tone)(uint32_t freq_hz))
{
    if (s_buf || rate == 0) return false;
    s_buf = heap_caps_malloc(FOS_BUZZER_PCM_BUFS * FOS_BUZZER_PCM_SAMPLES * sizeof(uint16_t),
                             MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!s_buf) return false;
    s_filled = s_played = s_at = s_late = s_duty = 0;
    s_dry = s_ending = false;
    if (!fos_buzzer_lend(FOS_PIEZO_BITS, tone, &s_channel)) {
        heap_caps_free(s_buf);
        s_buf = NULL;
        return false;
    }
    /* The group's clock, counted once and kept: its watchdog has it on. */
    static bool s_clocked = false;
    if (!s_clocked) {
        PERIPH_RCC_ACQUIRE_ATOMIC(PERIPH_TIMG1_MODULE, users) {
            if (users == 0) {
                timer_ll_enable_bus_clock(GROUP, true);
            }
        }
        s_clocked = true;
    }
    timg_dev_t *hw = &TIMERG1;
    timer_ll_enable_counter(hw, TIMER, false);
    timer_ll_set_clock_source(GROUP, TIMER, GPTIMER_CLK_SRC_APB);
    timer_ll_set_clock_prescale(hw, TIMER, APB_CLK_FREQ / TIMER_HZ);
    timer_ll_set_count_direction(hw, TIMER, GPTIMER_COUNT_UP);
    timer_ll_set_reload_value(hw, TIMER, 0);
    timer_ll_trigger_soft_reload(hw, TIMER);
    timer_ll_set_alarm_value(hw, TIMER, (TIMER_HZ + rate / 2) / rate);
    timer_ll_enable_auto_reload(hw, TIMER, true);
    timer_ll_clear_intr_status(hw, TIMER_LL_EVENT_ALARM(TIMER));
    /* Level 3: over Wi-Fi's and the display's, or their work is heard. */
    if (esp_intr_alloc(ETS_TG1_T0_LEVEL_INTR_SOURCE, ESP_INTR_FLAG_IRAM | ESP_INTR_FLAG_LEVEL3, on_sample, NULL,
                       &s_intr) != ESP_OK) {
        s_intr = NULL;
        fos_buzzer_pcm_end();
        return false;
    }
    timer_ll_enable_intr(hw, TIMER_LL_EVENT_ALARM(TIMER), true);
    timer_ll_enable_alarm(hw, TIMER, true);
    timer_ll_enable_counter(hw, TIMER, true);
    return true;
}

uint16_t *fos_buzzer_pcm_next(void)
{
    if (!s_buf || s_filled - s_played >= FOS_BUZZER_PCM_BUFS) return NULL;
    return s_buf + (s_filled % FOS_BUZZER_PCM_BUFS) * FOS_BUZZER_PCM_SAMPLES;
}

void fos_buzzer_pcm_filled(void)
{
    s_filled = s_filled + 1;
}

uint32_t fos_buzzer_pcm_late(void)
{
    return s_late;
}

void fos_buzzer_pcm_end(void)
{
    if (!s_buf) return;
    if (s_intr) {
        s_ending = true;
        for (int i = 0; i < 10 && s_duty > 0; i++) vTaskDelay(pdMS_TO_TICKS(10));
    }
    timer_ll_enable_counter(&TIMERG1, TIMER, false);
    timer_ll_enable_intr(&TIMERG1, TIMER_LL_EVENT_ALARM(TIMER), false);
    if (s_intr) esp_intr_free(s_intr);
    s_intr = NULL;
    fos_buzzer_take_back();
    heap_caps_free(s_buf);
    s_buf = NULL;
}

#endif
