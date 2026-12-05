/* A panel controller's three-wire read, bit-banged before the SPI bus
 * starts (epd_probe.h). */
#include "epd_probe.h"

#include <stdbool.h>

#include "driver/gpio.h"
#include "esp_rom_sys.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static void probe_tick(void)
{
    esp_rom_delay_us(1); /* ~500 kHz: the controllers' read timing with room */
}

static void probe_output(int pin, int level)
{
    gpio_set_direction((gpio_num_t)pin, GPIO_MODE_OUTPUT);
    gpio_set_level((gpio_num_t)pin, level);
}

/* A byte clocked out on the data line (`read` false) or in from it, most
 * significant bit first: the bit is set or sampled half a tick before SCK
 * rises. */
static uint8_t probe_byte(const fos_epd_probe_pins_t *p, uint8_t value, bool read)
{
    for (int i = 0; i < 8; i++) {
        if (!read) gpio_set_level((gpio_num_t)p->mosi, (value & 0x80) ? 1 : 0);
        probe_tick();
        value = (uint8_t)(value << 1);
        if (read && gpio_get_level((gpio_num_t)p->mosi)) value |= 1;
        gpio_set_level((gpio_num_t)p->sck, 1);
        probe_tick();
        gpio_set_level((gpio_num_t)p->sck, 0);
    }
    return value;
}

void fos_epd_probe_take(const fos_epd_probe_pins_t *p)
{
    probe_output(p->cs, 1);
    probe_output(p->sck, 0);
    probe_output(p->dc, 0);
    probe_output(p->mosi, 0);
    if (p->busy >= 0) gpio_set_direction((gpio_num_t)p->busy, GPIO_MODE_INPUT);
}

void fos_epd_probe_wait_ms(int ms)
{
    if (ms <= 2) esp_rom_delay_us((uint32_t)ms * 1000u);
    else vTaskDelay(pdMS_TO_TICKS(ms) ? pdMS_TO_TICKS(ms) : 1);
}

void fos_epd_probe_reset(const fos_epd_probe_pins_t *p, int low_ms)
{
    gpio_hold_dis((gpio_num_t)p->rst);
    probe_output(p->rst, 1);
    fos_epd_probe_wait_ms(2);
    gpio_set_level((gpio_num_t)p->rst, 0);
    fos_epd_probe_wait_ms(low_ms);
    gpio_set_level((gpio_num_t)p->rst, 1);
}

void fos_epd_probe_read(const fos_epd_probe_pins_t *p, uint8_t command, uint8_t *out, int len)
{
    probe_output(p->mosi, 0);
    gpio_set_level((gpio_num_t)p->dc, 0);
    gpio_set_level((gpio_num_t)p->cs, 0);
    probe_tick();
    probe_byte(p, command, false);
    gpio_set_level((gpio_num_t)p->dc, 1);
    gpio_set_direction((gpio_num_t)p->mosi, GPIO_MODE_INPUT);
    gpio_set_pull_mode((gpio_num_t)p->mosi, GPIO_PULLUP_ONLY);
    probe_tick();
    for (int i = 0; i < len; i++) out[i] = probe_byte(p, 0, true);
    gpio_set_level((gpio_num_t)p->cs, 1);
    probe_output(p->mosi, 0);
}

void fos_epd_probe_release(const fos_epd_probe_pins_t *p)
{
    gpio_set_direction((gpio_num_t)p->sck, GPIO_MODE_INPUT);
    gpio_set_direction((gpio_num_t)p->mosi, GPIO_MODE_INPUT);
    gpio_set_direction((gpio_num_t)p->dc, GPIO_MODE_INPUT);
    gpio_set_direction((gpio_num_t)p->cs, GPIO_MODE_INPUT);
    gpio_set_pull_mode((gpio_num_t)p->cs, GPIO_PULLUP_ONLY);
    if (p->rst >= 0) gpio_set_direction((gpio_num_t)p->rst, GPIO_MODE_INPUT);
}
