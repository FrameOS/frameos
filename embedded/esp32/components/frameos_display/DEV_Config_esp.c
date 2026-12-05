/*
 * Waveshare DEV_Config on ESP-IDF: hardware SPI via spi_master, GPIO via
 * driver/gpio, delays via FreeRTOS. Pins live in the same module-global
 * variables the Pi version uses, set at runtime through DEV_SetPinConfig.
 */
#include "DEV_Config.h"
#include "fos_bus_share.h"

#include <stdarg.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"

static const char *TAG = "dev_config";

/* Defaults match fos_defaults.h (XIAO ESP32-S3); remapped via DEV_SetPinConfig. */
int EPD_RST_PIN = 5;
int EPD_DC_PIN = 4;
int EPD_CS_PIN = 3;
int EPD_CS_M_PIN = 3;
int EPD_CS_S_PIN = -1;
int EPD_BUSY_PIN = 6;
int EPD_PWR_PIN = -1;
int EPD_MOSI_PIN = 9;
int EPD_SCLK_PIN = 7;
/* Only a controller that answers has one (the IT8951, DEV_SetReadPin). */
int EPD_MISO_PIN = -1;

#define EPD_SPI_HOST SPI2_HOST
#define EPD_SPI_HZ (8 * 1000 * 1000)
#define EPD_SPI_MAX_TRANSFER 4096

static spi_device_handle_t s_spi = NULL;
static bool s_initialized = false;
/* The panel's SPI clock: EPD_SPI_HZ unless its driver asks for more
 * (DEV_SetSpiClock; the IT8951 runs at 20 MHz). */
static int s_spi_hz = EPD_SPI_HZ;
/* The SPI bus under the panel. Brought up once, by whoever asks first: the
 * panel (no MISO: every EPD but the IT8951 is write-only) or an SD card that
 * shares the bus (the Seeed reTerminal E-series hang their TF socket off the
 * panel's SCK/MOSI with their own MISO and CS; on the E1003 the IT8951
 * answers on that same MISO) — then the bus stays up for both and the panel
 * takes it for the whole of a refresh (DEV_SPI_Acquire). */
static bool s_bus_ready = false;
static bool s_bus_shared = false;
static int s_bus_miso = -1;
/* Who holds the shared bus and whether the panel is listening: a wait it
 * sleeps through lets a card read in between (fos_bus_share.h). */
static fos_bus_share_t s_share;

int DEV_SPI_Bus_Init(int miso_pin)
{
    if (s_bus_ready) {
        if (miso_pin >= 0 && s_bus_miso != miso_pin) {
            /* The panel came first and routed no MISO: the card cannot read
             * on this bus. Boot mounts the card before the first refresh, so
             * this is a remount after a pin change: a restart fixes it. */
            ESP_LOGW(TAG, "SPI bus is up without MISO %d; restart to share it", miso_pin);
            return 1;
        }
        return 0;
    }
    spi_bus_config_t bus_config = {
        .mosi_io_num = EPD_MOSI_PIN,
        .miso_io_num = miso_pin,
        .sclk_io_num = EPD_SCLK_PIN,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
        .max_transfer_sz = EPD_SPI_MAX_TRANSFER,
    };
    esp_err_t err = spi_bus_initialize(EPD_SPI_HOST, &bus_config, SPI_DMA_CH_AUTO);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "spi_bus_initialize failed: %s", esp_err_to_name(err));
        return 1;
    }
    s_bus_ready = true;
    s_bus_miso = miso_pin;
    return 0;
}

int DEV_SPI_Bus_Share(int miso_pin)
{
    if (DEV_SPI_Bus_Init(miso_pin) != 0) return -1;
    s_bus_shared = true;
    s_share.shared = true;
    return (int)EPD_SPI_HOST;
}

void DEV_SPI_Acquire(void)
{
    if (s_bus_shared && s_spi) {
        spi_device_acquire_bus(s_spi, portMAX_DELAY);
        fos_bus_share_take(&s_share);
    }
}

void DEV_SPI_Release(void)
{
    if (s_bus_shared && s_spi) {
        fos_bus_share_give(&s_share);
        spi_device_release_bus(s_spi);
    }
}

uint32_t DEV_SPI_Bus_Yields(void)
{
    return s_share.yields;
}

void DEV_SetPinConfig(int rst, int dc, int cs, int cs2, int busy, int sclk, int mosi, int pwr)
{
    if (s_initialized) {
        ESP_LOGW(TAG, "pin config changed after init; call DEV_Module_Exit first");
    }
    if (rst >= 0) EPD_RST_PIN = rst;
    if (dc >= 0) EPD_DC_PIN = dc;
    if (cs >= 0) {
        EPD_CS_PIN = cs;
        EPD_CS_M_PIN = cs;
    }
    EPD_CS_S_PIN = cs2;
    if (busy >= 0) EPD_BUSY_PIN = busy;
    if (sclk >= 0) EPD_SCLK_PIN = sclk;
    if (mosi >= 0) EPD_MOSI_PIN = mosi;
    EPD_PWR_PIN = pwr;
}

void DEV_SetSpiClock(int hz)
{
    if (s_initialized) {
        ESP_LOGW(TAG, "SPI clock changed after init; call DEV_Module_Exit first");
    }
    s_spi_hz = hz > 0 ? hz : EPD_SPI_HZ;
}

void DEV_SetReadPin(int miso)
{
    if (s_initialized) {
        ESP_LOGW(TAG, "read pin changed after init; call DEV_Module_Exit first");
    }
    EPD_MISO_PIN = miso;
    EPD_DC_PIN = -1;
}

static DEV_DebugLogFn s_debug_log = NULL;

void DEV_SetDebugLog(DEV_DebugLogFn fn)
{
    s_debug_log = fn;
}

int DEV_Debug_Enabled(void)
{
    return s_debug_log != NULL || esp_log_level_get(TAG) >= ESP_LOG_DEBUG;
}

void DEV_Debug_Log(const char *action, const char *extraJson)
{
    if (s_debug_log != NULL) {
        s_debug_log(action, extraJson);
        return;
    }
    ESP_LOGD(TAG, "%s {%s}", action ? action : "", extraJson ? extraJson : "");
}

void DEV_Error(const char *fmt, ...)
{
    char buf[256];
    va_list args;
    va_start(args, fmt);
    vsnprintf(buf, sizeof(buf), fmt, args);
    va_end(args);
    ESP_LOGE(TAG, "%s", buf);
}

int DEV_TakeError(char *buf, size_t len)
{
    (void)buf;
    (void)len;
    return 0;
}

/* A pin slot a panel does not use is -1, which reaches here as 0xFFFF. */
void DEV_Digital_Write(UWORD Pin, UBYTE Value)
{
    if (Pin >= GPIO_NUM_MAX) return;
    gpio_set_level(Pin, Value);
    /* The panel's chip selects: while one is low it listens, and the bus is
     * not let go (DEV_Delay_ms). */
    if ((int)Pin == EPD_CS_PIN) fos_bus_share_select(&s_share, FOS_BUS_CS_MAIN, Value == 0);
    if ((int)Pin == EPD_CS_M_PIN) fos_bus_share_select(&s_share, FOS_BUS_CS_M, Value == 0);
    if ((int)Pin == EPD_CS_S_PIN) fos_bus_share_select(&s_share, FOS_BUS_CS_S, Value == 0);
}

UBYTE DEV_Digital_Read(UWORD Pin)
{
    if (Pin >= GPIO_NUM_MAX) return 0;
    return (UBYTE)gpio_get_level(Pin);
}

void DEV_Delay_ms(UDOUBLE xms)
{
    if (xms == 0) return;
    TickType_t ticks = pdMS_TO_TICKS(xms);
    /* A wait in a refresh the panel is not listening through (every busy
     * loop sleeps here): the bus goes to a card that shares it for the wait,
     * and comes back after (fos_bus_share.h). A card read during a Spectra's
     * 30 s waveform waited for all of it. */
    bool yield = s_spi && fos_bus_share_may_yield(&s_share);
    if (yield) {
        s_share.yields++;
        spi_device_release_bus(s_spi);
    }
    vTaskDelay(ticks > 0 ? ticks : 1);
    if (yield) spi_device_acquire_bus(s_spi, portMAX_DELAY);
}

UDOUBLE DEV_Millis(void)
{
    return (UDOUBLE)(esp_timer_get_time() / 1000);
}

void DEV_SPI_WriteByte(UBYTE Value)
{
    spi_transaction_t t = {
        .length = 8,
        .tx_buffer = &Value,
    };
    spi_device_polling_transmit(s_spi, &t);
}

void DEV_SPI_Write_nByte(uint8_t *pData, uint32_t Len)
{
    while (Len > 0) {
        uint32_t chunk = Len > EPD_SPI_MAX_TRANSFER ? EPD_SPI_MAX_TRANSFER : Len;
        spi_transaction_t t = {
            .length = chunk * 8,
            .tx_buffer = pData,
            .override_freq_hz = (uint32_t)s_spi_hz, /* after a DEV_SPI_Read16 */
        };
        spi_device_polling_transmit(s_spi, &t);
        pData += chunk;
        Len -= chunk;
    }
}

UWORD DEV_SPI_Transfer16(UWORD Value)
{
    spi_transaction_t t = {
        .flags = SPI_TRANS_USE_TXDATA | SPI_TRANS_USE_RXDATA,
        .length = 16,
        .tx_data = {(uint8_t)(Value >> 8), (uint8_t)(Value & 0xFF)},
        .override_freq_hz = (uint32_t)s_spi_hz, /* after a DEV_SPI_Read16 */
    };
    if (spi_device_polling_transmit(s_spi, &t) != ESP_OK) return 0;
    return (UWORD)((t.rx_data[0] << 8) | t.rx_data[1]);
}

UWORD DEV_SPI_Read16(int hz)
{
    spi_transaction_t t = {
        .flags = SPI_TRANS_USE_TXDATA | SPI_TRANS_USE_RXDATA,
        .length = 16,
        .override_freq_hz = (uint32_t)hz,
    };
    if (spi_device_polling_transmit(s_spi, &t) != ESP_OK) return 0;
    return (UWORD)((t.rx_data[0] << 8) | t.rx_data[1]);
}

/* Software (bit-bang) SPI, used by a few panels for register reads. */
void DEV_SPI_SendData(UBYTE Reg)
{
    gpio_set_direction(EPD_MOSI_PIN, GPIO_MODE_OUTPUT);
    gpio_set_level(EPD_CS_PIN, 0);
    for (int i = 0; i < 8; i++) {
        gpio_set_level(EPD_SCLK_PIN, 0);
        gpio_set_level(EPD_MOSI_PIN, (Reg & 0x80) ? 1 : 0);
        Reg <<= 1;
        esp_rom_delay_us(1);
        gpio_set_level(EPD_SCLK_PIN, 1);
        esp_rom_delay_us(1);
    }
    gpio_set_level(EPD_SCLK_PIN, 0);
    gpio_set_level(EPD_CS_PIN, 1);
}

void DEV_SPI_SendnData(UBYTE *Reg)
{
    UDOUBLE size = strlen((const char *)Reg);
    for (UDOUBLE i = 0; i < size; i++) {
        DEV_SPI_SendData(Reg[i]);
    }
}

UBYTE DEV_SPI_ReadData(void)
{
    UBYTE value = 0;
    gpio_set_direction(EPD_MOSI_PIN, GPIO_MODE_INPUT);
    gpio_set_level(EPD_CS_PIN, 0);
    for (int i = 0; i < 8; i++) {
        value <<= 1;
        gpio_set_level(EPD_SCLK_PIN, 0);
        esp_rom_delay_us(1);
        gpio_set_level(EPD_SCLK_PIN, 1);
        value |= gpio_get_level(EPD_MOSI_PIN) & 0x01;
        esp_rom_delay_us(1);
    }
    gpio_set_level(EPD_SCLK_PIN, 0);
    gpio_set_level(EPD_CS_PIN, 1);
    gpio_set_direction(EPD_MOSI_PIN, GPIO_MODE_OUTPUT);
    return value;
}

/* A register read on the panel's one data line (docs/epaper-waveforms.md):
 * the controller answers on SDA, the bus's MOSI (3-wire SPI). A device of
 * its own in half-duplex 3-wire mode, which turns MOSI around inside the SPI
 * peripheral (no pin is taken off the bus), at 1 MHz, there for the read
 * alone. On a bus shared with a card the panel already holds it
 * (DEV_SPI_Acquire): the hold passes to the read's device and back. The
 * bytes read, or -1, which the caller takes as "keep the stock waveform". */
#define EPD_SPI_READ_HZ (1000 * 1000)

int DEV_SPI_ReadRegister(UBYTE Reg, UBYTE *pData, UDOUBLE Len)
{
    if (!s_initialized || s_spi == NULL || pData == NULL || Len == 0 || EPD_DC_PIN < 0) return -1;
    spi_device_interface_config_t cfg = {
        .clock_speed_hz = EPD_SPI_READ_HZ,
        .mode = 0,
        .spics_io_num = -1,
        .queue_size = 1,
        .flags = SPI_DEVICE_3WIRE | SPI_DEVICE_HALFDUPLEX,
    };
    spi_device_handle_t rd = NULL;
    if (spi_bus_add_device(EPD_SPI_HOST, &cfg, &rd) != ESP_OK) return -1;
    bool held = s_bus_shared && s_share.held;
    if (held) spi_device_release_bus(s_spi);
    if (s_bus_shared) spi_device_acquire_bus(rd, portMAX_DELAY);

    gpio_set_level(EPD_DC_PIN, 0);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    spi_transaction_t cmd = {
        .length = 8,
        .tx_buffer = &Reg,
    };
    bool ok = spi_device_polling_transmit(rd, &cmd) == ESP_OK;
    gpio_set_level(EPD_DC_PIN, 1);
    UDOUBLE got = 0;
    while (ok && got < Len) {
        UDOUBLE chunk = Len - got > EPD_SPI_MAX_TRANSFER ? EPD_SPI_MAX_TRANSFER : Len - got;
        spi_transaction_t rx = {
            .length = 0,
            .rxlength = chunk * 8,
            .rx_buffer = pData + got,
        };
        ok = spi_device_polling_transmit(rd, &rx) == ESP_OK;
        if (ok) got += chunk;
    }
    DEV_Digital_Write(EPD_CS_PIN, 1);

    if (s_bus_shared) spi_device_release_bus(rd);
    spi_bus_remove_device(rd);
    if (held) spi_device_acquire_bus(s_spi, portMAX_DELAY);
    return ok ? (int)Len : -1;
}

static void configure_output(int pin, int level)
{
    if (pin < 0) return;
    gpio_reset_pin(pin);
    gpio_set_direction(pin, GPIO_MODE_OUTPUT);
    gpio_set_level(pin, level);
}

UBYTE DEV_Module_Init(void)
{
    if (s_initialized) {
        return 0;
    }
    ESP_LOGI(TAG, "init: rst=%d dc=%d cs=%d cs2=%d busy=%d sck=%d mosi=%d pwr=%d miso=%d",
             EPD_RST_PIN, EPD_DC_PIN, EPD_CS_PIN, EPD_CS_S_PIN, EPD_BUSY_PIN,
             EPD_SCLK_PIN, EPD_MOSI_PIN, EPD_PWR_PIN, EPD_MISO_PIN);

    configure_output(EPD_RST_PIN, 1);
    configure_output(EPD_DC_PIN, 0);
    configure_output(EPD_CS_PIN, 1);
    configure_output(EPD_CS_S_PIN, 1);
    fos_bus_share_deselect_all(&s_share);
    configure_output(EPD_PWR_PIN, 1);

    gpio_reset_pin(EPD_BUSY_PIN);
    gpio_set_direction(EPD_BUSY_PIN, GPIO_MODE_INPUT);
    /* Pull up so a disconnected panel reads "idle" and the vendor busy-wait
     * loops fall through instead of spinning to their 120s timeout. */
    gpio_set_pull_mode(EPD_BUSY_PIN, GPIO_PULLUP_ONLY);

    if (DEV_SPI_Bus_Init(EPD_MISO_PIN) != 0) {
        return 1;
    }
    spi_device_interface_config_t dev_config = {
        .clock_speed_hz = s_spi_hz,
        .mode = 0,
        .spics_io_num = -1, /* vendor drivers toggle CS manually */
        .queue_size = 4,
    };
    esp_err_t err = spi_bus_add_device(EPD_SPI_HOST, &dev_config, &s_spi);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "spi_bus_add_device failed: %s", esp_err_to_name(err));
        if (!s_bus_shared) {
            spi_bus_free(EPD_SPI_HOST);
            s_bus_ready = false;
        }
        return 1;
    }
    s_initialized = true;
    return 0;
}

void DEV_Module_Exit(void)
{
    if (!s_initialized) return;
    if (s_spi) {
        spi_bus_remove_device(s_spi);
        s_spi = NULL;
    }
    if (!s_bus_shared) {
        spi_bus_free(EPD_SPI_HOST);
        s_bus_ready = false;
    }
    DEV_Digital_Write(EPD_CS_PIN, 0);
    if (EPD_CS_S_PIN >= 0) DEV_Digital_Write(EPD_CS_S_PIN, 0);
    if (EPD_PWR_PIN >= 0) DEV_Digital_Write(EPD_PWR_PIN, 0);
    DEV_Digital_Write(EPD_DC_PIN, 0);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    s_initialized = false;
}

/* The static helpers several vendor drivers write the same (SendCommand,
 * SendData, the resets, ...), once: fold_panel_helpers.py writes them when
 * it copies the drivers into the build (CMakeLists.txt). Here they stand
 * beside the drivers in the link order and beside the DEV_ functions they
 * call, so a driver's call to one stays a short CALL8. */
#if __has_include("fos_epd_folded.inc")
#include "fos_epd_folded.inc"
#endif
