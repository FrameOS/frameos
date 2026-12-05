/* The Waveshare ESP32-S3-RLCD-4.2's ST7305 reflective LCD (rlcd_st7305.h). */
#include "rlcd_st7305.h"

#include <stdbool.h>
#include <string.h>

#include "DEV_Config.h"

#define RLCD_W FOS_RLCD_ST7305_WIDTH
#define RLCD_H FOS_RLCD_ST7305_HEIGHT
#define RLCD_ROW_BYTES (RLCD_W / 8)
/* The controller's RAM holds the glass as it stands, 300 wide and 400 tall,
 * a byte a block of two of its rows by four of its columns. Turned into the
 * landscape picture: a run of RLCD_RUN bytes per pair of picture columns,
 * each byte four picture rows from the bottom up. */
#define RLCD_RUN (RLCD_H / 4)
#define RLCD_RUNS (RLCD_W / 2)
/* Runs converted and sent at a time, one SPI transaction each: 300 bytes of
 * the refresh task's 5 KB stack. */
#define RLCD_RUNS_PER_CHUNK 4

#define RLCD_END 0xFF

/* Waveshare's bring-up, byte for byte: {command, data length, data...}. */
static const UBYTE k_power_on[] = {
    0xD6, 2, 0x17, 0x02,                   /* NVM load */
    0xD1, 1, 0x01,                         /* booster on */
    0xC0, 2, 0x11, 0x04,                   /* gate voltages */
    0xC1, 4, 0x41, 0x41, 0x41, 0x41,       /* source high, high power mode */
    0xC2, 4, 0x19, 0x19, 0x19, 0x19,       /* source low, high power mode */
    0xC4, 4, 0x41, 0x41, 0x41, 0x41,       /* source high, low power mode */
    0xC5, 4, 0x19, 0x19, 0x19, 0x19,       /* source low, low power mode */
    0xD8, 2, 0xA6, 0xE9,                   /* oscillator */
    0xB2, 1, 0x05,                         /* frame rate */
    0xB3, 10, 0xE5, 0xF6, 0x05, 0x46, 0x77, 0x77, 0x77, 0x77, 0x76, 0x45, /* gate EQ, high power */
    0xB4, 8, 0x05, 0x46, 0x77, 0x77, 0x77, 0x77, 0x76, 0x45,             /* gate EQ, low power */
    0x62, 3, 0x32, 0x03, 0x1F,             /* gate timing */
    0xB7, 1, 0x13,                         /* source EQ */
    0xB0, 1, 0x64,                         /* gate lines */
    RLCD_END,
};
/* After sleep out. */
static const UBYTE k_panel[] = {
    0xC9, 1, 0x00, /* source voltage select */
    0x36, 1, 0x48, /* memory access */
    0x3A, 1, 0x11, /* data format */
    0xB9, 1, 0x20, /* gamma */
    0xB8, 1, 0x29, /* panel */
    0x21, 0,       /* inversion on: a set bit is white */
    0x35, 1, 0x00, /* tearing effect line on */
    0xD0, 1, 0xFF, /* auto power down */
    0x38, 0,       /* high power mode */
    0x29, 0,       /* display on */
    RLCD_END,
};
/* The whole RAM as the window a picture is written into. */
static const UBYTE k_window[] = {
    0x2A, 2, 0x12, 0x2A, /* columns */
    0x2B, 2, 0x00, 0xC7, /* rows */
    RLCD_END,
};

static bool s_ready = false;

static void rlcd_send(UBYTE command, const UBYTE *data, int len)
{
    DEV_Digital_Write(EPD_DC_PIN, 0);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(command);
    if (len > 0) {
        DEV_Digital_Write(EPD_DC_PIN, 1);
        DEV_SPI_Write_nByte((uint8_t *)data, (uint32_t)len);
    }
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

static void rlcd_run(const UBYTE *seq)
{
    for (; seq[0] != RLCD_END; seq += 2 + seq[1]) rlcd_send(seq[0], seq + 2, seq[1]);
}

int fos_rlcd_st7305_init(void)
{
    if (s_ready) return 0;
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(50);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    DEV_Delay_ms(20);
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(50);
    rlcd_run(k_power_on);
    rlcd_send(0x11, NULL, 0); /* sleep out */
    DEV_Delay_ms(200);
    rlcd_run(k_panel);
    s_ready = true;
    return 0;
}

/* RAM write: the window, then `fill` or the picture `buf` converted a few
 * runs at a time under one chip select. */
static void rlcd_write(const uint8_t *buf, uint8_t fill)
{
    uint8_t chunk[RLCD_RUN * RLCD_RUNS_PER_CHUNK];
    rlcd_run(k_window);
    DEV_Digital_Write(EPD_DC_PIN, 0);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(0x2C);
    DEV_Digital_Write(EPD_DC_PIN, 1);
    for (int run = 0; run < RLCD_RUNS; run += RLCD_RUNS_PER_CHUNK) {
        uint8_t *out = chunk;
        for (int r = run; r < run + RLCD_RUNS_PER_CHUNK; r++) {
            if (!buf) {
                memset(out, fill, RLCD_RUN);
                out += RLCD_RUN;
                continue;
            }
            /* Picture columns x and x + 1 are two bits of one byte of a row. */
            int x = r * 2;
            int shift = 6 - (x & 7);
            const uint8_t *column = buf + (x >> 3);
            for (int block = 0; block < RLCD_RUN; block++) {
                /* Four rows from the bottom up: 299 - 4 * block, then up. */
                const uint8_t *row = column + (size_t)(RLCD_H - 1 - 4 * block) * RLCD_ROW_BYTES;
                *out++ = (uint8_t)((((row[0] >> shift) & 3) << 6) |
                                   (((row[-RLCD_ROW_BYTES] >> shift) & 3) << 4) |
                                   (((row[-2 * RLCD_ROW_BYTES] >> shift) & 3) << 2) |
                                   ((row[-3 * RLCD_ROW_BYTES] >> shift) & 3));
            }
        }
        DEV_SPI_Write_nByte(chunk, sizeof(chunk));
    }
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

void fos_rlcd_st7305_display(uint8_t *buf)
{
    rlcd_write(buf, 0);
}

void fos_rlcd_st7305_clear(void)
{
    rlcd_write(NULL, 0xFF);
}

void fos_rlcd_st7305_sleep(void)
{
    /* Keep showing the picture. */
}

_Static_assert(RLCD_RUNS % RLCD_RUNS_PER_CHUNK == 0, "whole chunks of runs");
_Static_assert(RLCD_H % 4 == 0 && RLCD_W % 8 == 0, "whole blocks");
