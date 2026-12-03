/*
 * The board's I2C peripheral buses and the chips FrameOS knows on them.
 *
 * A board preset (or `set i2c_buses sda=19,scl=20;sda=39,scl=40`) names up to
 * two buses; at boot each is probed for the chips FrameOS knows — the
 * reTerminal E-series' PCF8563 real-time clock at 0x51 (fos_rtc.c),
 * Sensirion SHT4x climate sensor at 0x44 and Silergy SY6974B charger at 0x6b
 * (fos_charger.c, a BQ2560x-compatible register map), the reTerminal
 * Sticky's TI BQ27220 fuel gauge at 0x55 (fos_gauge.c) and LSM6DS3TR-C IMU
 * at 0x6a, the Waveshare boards' ES8311 DAC at 0x18 (the ESP-Mosaico's at
 * 0x19) and ES7210 ADC at 0x40 (fos_codec.c), the ESP-Mosaico's BMI270 IMU
 * at 0x69 (fos_imu.c) — and what answers is used. The console's `i2c` command prints the result and probes again.
 *
 * One mutex for every transaction: the render task (the power decision), the
 * HTTP server (/status), the console and the cloud client all read.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "driver/i2c_master.h"
#include "esp_err.h"

typedef enum {
    FOS_I2C_PCF8563 = 0, /* real-time clock, 0x51 (or a PCF85063 there: fos_rtc.c) */
    FOS_I2C_SHT4X = 1,   /* temperature / humidity, 0x44 */
    FOS_I2C_SY6974B = 2, /* battery charger, 0x6b */
    FOS_I2C_BQ27220 = 3, /* battery fuel gauge, 0x55 (fos_gauge.c; the reTerminal Sticky) */
    FOS_I2C_LSM6DS3 = 4, /* six-axis IMU, 0x6a (the Sticky; presence only) */
    FOS_I2C_ES8311 = 5,  /* audio codec, 0x18 or 0x19 (fos_codec.c; the Waveshare boards, the ESP-Mosaico) */
    FOS_I2C_ES7210 = 6,  /* audio ADC, 0x40 (fos_codec.c; the same two) */
    FOS_I2C_AXP2101 = 7, /* PMIC with a fuel gauge, 0x34 (fos_gauge.c; the Waveshare PhotoPainter) */
    FOS_I2C_TCA9554 = 8, /* 8-bit IO expander, 0x20 (the AMOLED 1.75's PWR key on P4: fos_buttons.c) */
    /* Six-axis IMU, 0x6b (the AMOLED 1.75: fos_imu.c). The SY6974B's address
     * too: whichever says WHO_AM_I 0x05 at register 0 is the IMU. */
    FOS_I2C_QMI8658 = 9,
    /* Fuel gauge, 0x63 (fos_gauge.c; the XTEINK X4 Pro). The CrowPanel
     * watch's touch controller answers there too: only a chip whose version
     * register reads a CW2017's is one. */
    FOS_I2C_CW2017 = 10,
    /* Six-axis IMU, 0x69 or 0x68 (the ESP-Mosaico: fos_imu.c), CHIP_ID 0x24. */
    FOS_I2C_BMI270 = 11,
    FOS_I2C_CHIP_COUNT
} fos_i2c_chip_t;

/* Bring up the configured buses and probe them. Safe to call again (the
 * console's rescan, a settings push): tears the old buses down first. */
esp_err_t fos_i2c_init(void);
/* Whether the chip answered on one of the buses. */
bool fos_i2c_present(fos_i2c_chip_t chip);
/* Register reads and writes: a one-byte register address, then `len` bytes. */
esp_err_t fos_i2c_read(fos_i2c_chip_t chip, uint8_t reg, uint8_t *buf, size_t len);
esp_err_t fos_i2c_write(fos_i2c_chip_t chip, uint8_t reg, const uint8_t *buf, size_t len);
/* A one-byte command, a wait while the chip works, then `len` bytes back:
 * the SHT4x's measurement (fos_climate.c). The bus stays locked meanwhile. */
esp_err_t fos_i2c_command_read(fos_i2c_chip_t chip, uint8_t command, uint32_t wait_ms, uint8_t *buf, size_t len);
/* The bus open on these pins, for a driver whose chip shares it with the
 * ones above (the reTerminal E1003's GT911 touch controller sits on the
 * clock's bus: fos_touch.c). The driver adds its own device; a lent bus
 * survives a rescan. NULL when no configured bus runs on those pins. */
i2c_master_bus_handle_t fos_i2c_lend_bus(int sda, int scl);
/* The chip's name as the console and the hardware report spell it. */
const char *fos_i2c_chip_name(fos_i2c_chip_t chip);
/* The IO expander's input register (FOS_I2C_TCA9554, register 0): a bit per
 * pin, the level it reads. ESP_ERR_NOT_FOUND without one. */
esp_err_t fos_i2c_expander_input(uint8_t *value);
/* One byte to `addr` on the first bus, no register: a coprocessor's command
 * (the CrowPanel Advance 7.0"'s backlight, main.c). */
esp_err_t fos_i2c_command(uint8_t addr, uint8_t byte);
/* One line: `sda19/scl20: pcf8563 sht4x; sda39/scl40: sy6974b`, or "none". */
void fos_i2c_summary(char *out, size_t out_len);
