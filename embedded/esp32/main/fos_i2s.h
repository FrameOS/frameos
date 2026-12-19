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

/* The receiver below is I2S0 of the S3 and of the S31 (the ESP-Mosaico's
 * codec), the same HAL calls on both. The classic ESP32 decodes PDM as well,
 * without the GDMA this receiver is fed by. */
#if SOC_I2S_SUPPORTS_PDM2PCM && SOC_GDMA_SUPPORTED && (CONFIG_IDF_TARGET_ESP32S3 || CONFIG_IDF_TARGET_ESP32S31)
#define FOS_I2S_REGISTERS 1
#else
#define FOS_I2S_REGISTERS 0
#endif

#if FOS_I2S_REGISTERS
#include "esp_idf_version.h"
#include "hal/hal_utils.h"
#include "soc/gpio_sig_map.h"

/* What differs between the two: the clock (the S3's PLL 160 MHz; the S31
 * has no PLL among its I2S clocks, so XTAL 40 MHz), each MCLK's divider
 * from it (the codec's 4.096 MHz, the PDM microphone's 8.192 MHz, both
 * exact), the DMA trigger (one per channel on the S31), the signal names,
 * and ESP-IDF 6's GDMA allocation (a pair, either half NULL). */
#if CONFIG_IDF_TARGET_ESP32S31
#define FOS_I2S_CLK_SRC I2S_CLK_SRC_XTAL
#define FOS_I2S_CLK_SRC_HZ 40000000u
#define FOS_I2S_CODEC_MCLK_DIV {.integer = 9, .denominator = 64, .numerator = 49}
#define FOS_I2S_PDM_MCLK_DIV {.integer = 4, .denominator = 128, .numerator = 113}
#define FOS_I2S_DMA_TRIGGER GDMA_MAKE_TRIGGER(GDMA_TRIG_PERIPH_I2S0CH, 0)
#define I2S0_MCLK_OUT_IDX I2S0_MCLK_PAD_OUT_IDX
#define I2S0O_BCK_OUT_IDX I2S0_O_BCK_PAD_OUT_IDX
#define I2S0O_WS_OUT_IDX I2S0_O_WS_PAD_OUT_IDX
#define I2S0O_SD_OUT_IDX I2S0_O_SD_PAD_OUT_IDX
#define I2S0I_WS_OUT_IDX I2S0_I_WS_PAD_OUT_IDX
#define I2S0I_SD_IN_IDX I2S0_I_SD_PAD_IN_IDX
#else
#define FOS_I2S_CLK_SRC I2S_CLK_SRC_PLL_160M
#define FOS_I2S_CLK_SRC_HZ 160000000u
#define FOS_I2S_CODEC_MCLK_DIV {.integer = 39, .denominator = 16, .numerator = 1}
#define FOS_I2S_PDM_MCLK_DIV {.integer = 19, .denominator = 32, .numerator = 17}
#define FOS_I2S_DMA_TRIGGER GDMA_MAKE_TRIGGER(GDMA_TRIG_PERIPH_I2S, 0)
#endif
/* `dir`, not `direction`: IDF 5's field of that name is a designator. */
#if ESP_IDF_VERSION_MAJOR >= 6
#define FOS_I2S_NEW_DMA(dir, out)                                                \
    gdma_new_ahb_channel(&(gdma_channel_alloc_config_t){0},                     \
                         (dir) == GDMA_CHANNEL_DIRECTION_TX ? (out) : NULL,     \
                         (dir) == GDMA_CHANNEL_DIRECTION_RX ? (out) : NULL)
#else
#define FOS_I2S_NEW_DMA(dir, out) gdma_new_ahb_channel(&(gdma_channel_alloc_config_t){.direction = (dir)}, (out))
#endif

/* Power the controller, reset the receiver and set it to 16-bit samples
 * (`mono`: one slot's sample per frame), then clock it from PLL 160 MHz
 * through `mclk_div` and `bclk_div`. The MCLK binding (to the RX or the TX
 * clock) and the slot format are the caller's. */
void fos_i2s_rx_prepare(const hal_utils_clk_div_t *mclk_div, int bclk_div, bool mono);
#endif
