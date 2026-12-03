/*
 * The one I2S receiver on an ESP32-S3 (I2S0), shared by the two things that
 * read it: the PDM microphone (fos_mic.c) and the I2S codec's ADC
 * (fos_codec.c). The register sequence both need — the controller's clocks,
 * the RX unit as 16-bit samples, the RX clock dividers — lives once, in
 * fos_mic.c; each caller adds its own slot format and pins. Private to the
 * two: the HAL types in the signature are not for the rest of the firmware.
 */
#pragma once

#include <stdbool.h>

#include "sdkconfig.h"
#include "soc/soc_caps.h"

/* The receiver below is the S3's I2S0 as the S3 lays it out: its signal
 * names, its PLL 160 MHz clock, ESP-IDF 5.5's GDMA calls. The ESP32-S31
 * decodes PDM too, but its I2S is wired otherwise and it builds on ESP-IDF 6,
 * so neither its microphone nor its codec's speaker run yet. The classic
 * ESP32 decodes PDM as well, without the GDMA this receiver is fed by. */
#if SOC_I2S_SUPPORTS_PDM2PCM && SOC_GDMA_SUPPORTED && CONFIG_IDF_TARGET_ESP32S3
#define FOS_I2S_REGISTERS 1
#else
#define FOS_I2S_REGISTERS 0
#endif

#if FOS_I2S_REGISTERS
#include "hal/hal_utils.h"

/* Power the controller, reset the receiver and set it to 16-bit samples
 * (`mono`: one slot's sample per frame), then clock it from PLL 160 MHz
 * through `mclk_div` and `bclk_div`. The MCLK binding (to the RX or the TX
 * clock) and the slot format are the caller's. */
void fos_i2s_rx_prepare(const hal_utils_clk_div_t *mclk_div, int bclk_div, bool mono);
#endif
