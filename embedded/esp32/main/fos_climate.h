/*
 * The climate sensor: a Sensirion SHT4x (I2C 0x44) on every Seeed reTerminal
 * board (the Sticky, the E-series) and on the XIAO EE03. Two readers:
 * a scene, through frameos.climate() (docs/climate.md), and the panels whose
 * waveform is picked by temperature (the E1003's IT8951, the Sticky's SSD2677),
 * which ask before a refresh (fos_display_set_temperature_hook), as Seeed's
 * own firmware does.
 *
 * The decode is pure (main/tests/test_fos_i2c_devices.c argues with it); the
 * read goes through fos_i2c.c.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Measure temperature and humidity, high repeatability: six bytes back
 * after at most 8.3 ms (SHT4x datasheet, "Commands"). */
#define FOS_CLIMATE_CMD_MEASURE 0xFD
#define FOS_CLIMATE_MEASURE_MS 10

/* The sensor's CRC-8 over each two-byte word (polynomial 0x31, init 0xFF). */
uint8_t fos_climate_crc8(const uint8_t *data, size_t len);

/* A measurement's six bytes (temperature word, CRC, humidity word, CRC) to
 * hundredths of a degree Celsius and of a percent of relative humidity,
 * humidity clamped to 0..100 %. False when a CRC does not match. Pure. */
bool fos_climate_decode(const uint8_t raw[6], int *centi_celsius, int *centi_humidity);

#ifdef ESP_PLATFORM
#include "esp_err.h"
/* One measurement. ESP_ERR_NOT_FOUND without a sensor, ESP_ERR_INVALID_CRC
 * for a garbled answer. Either output may be NULL. */
esp_err_t fos_climate_read(int *centi_celsius, int *centi_humidity);
/* The reading for scenes: one measurement every five seconds at most, however
 * often a scene asks (each is 10 ms with the bus held), and the last one kept
 * for a minute when the sensor does not answer. 1 with a reading, 0 without
 * one, -1 without a sensor. Render task only. */
int fos_climate_latest(int *centi_celsius, int *centi_humidity);
#endif
