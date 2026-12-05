/*
 * Host tests for the Waveshare ESP32-S3-RLCD-4.2's ST7305 driver
 * (components/frameos_display/rlcd_st7305.c): what goes over the bus. The
 * DEV_Config calls are recorded here, so every byte the driver sends is
 * checked: the bring-up once a boot, the window before each picture, and the
 * picture's 15000 bytes in the controller's layout, pixel by pixel against
 * Waveshare's own formula (display_bsp.cpp's InitLandscapeLUT).
 *
 * Build and run (from embedded/esp32/):
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain/tests/lcd_board_shim \
 *      -Icomponents/frameos_display/include \
 *      components/frameos_display/rlcd_st7305.c main/tests/test_fos_rlcd_st7305.c \
 *      -o /tmp/test_fos_rlcd_st7305 && /tmp/test_fos_rlcd_st7305
 *
 * (backend/app/tasks/tests/test_esp32_rlcd.py does exactly that in CI.)
 */
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "DEV_Config.h"
#include "rlcd_st7305.h"

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond, ...)                                                       \
    do {                                                                       \
        g_checks++;                                                            \
        if (!(cond)) {                                                         \
            g_failures++;                                                      \
            printf("FAIL %s:%d: ", __func__, __LINE__);                        \
            printf(__VA_ARGS__);                                               \
            printf("\n");                                                      \
        }                                                                      \
    } while (0)

#define W FOS_RLCD_ST7305_WIDTH
#define H FOS_RLCD_ST7305_HEIGHT
#define RAM_BYTES (W * H / 8)

/* The board's pins (fos_console.c's preset row). */
int EPD_RST_PIN = 41;
int EPD_DC_PIN = 5;
int EPD_CS_PIN = 40;
int EPD_CS_M_PIN = 40;
int EPD_CS_S_PIN = -1;
int EPD_BUSY_PIN = 6;
int EPD_PWR_PIN = -1;
int EPD_MOSI_PIN = 12;
int EPD_SCLK_PIN = 11;
int EPD_MISO_PIN = -1;

/* What reached the controller: each command, and the data bytes after the
 * last one. Bytes clocked with CS high are counted as lost. */
static int g_dc = 0, g_cs = 1, g_rst = 1;
static uint8_t g_commands[256];
static int g_command_count = 0;
static uint8_t *g_data;
static int g_data_len = 0;
static int g_lost = 0;
static int g_resets = 0;
static UDOUBLE g_slept_ms = 0;

void DEV_Digital_Write(UWORD pin, UBYTE value)
{
    if ((int)pin == EPD_DC_PIN) g_dc = value;
    else if ((int)pin == EPD_CS_PIN) g_cs = value;
    else if ((int)pin == EPD_RST_PIN) {
        if (g_rst && !value) g_resets++;
        g_rst = value;
    }
}

static void clock_byte(UBYTE value)
{
    if (g_cs) {
        g_lost++;
        return;
    }
    if (!g_dc) {
        if (g_command_count < (int)sizeof(g_commands)) g_commands[g_command_count++] = value;
        g_data_len = 0;
        return;
    }
    if (g_data_len < RAM_BYTES + 16) g_data[g_data_len] = value;
    g_data_len++;
}

void DEV_SPI_WriteByte(UBYTE value) { clock_byte(value); }

void DEV_SPI_Write_nByte(uint8_t *data, uint32_t len)
{
    for (uint32_t i = 0; i < len; i++) clock_byte(data[i]);
}

void DEV_Delay_ms(UDOUBLE ms) { g_slept_ms += ms; }

static void reset_log(void)
{
    g_command_count = 0;
    g_data_len = 0;
    g_lost = 0;
    g_resets = 0;
    g_slept_ms = 0;
}

static int count_command(uint8_t command)
{
    int n = 0;
    for (int i = 0; i < g_command_count; i++) n += g_commands[i] == command;
    return n;
}

/* Waveshare's landscape mapping, as display_bsp.cpp writes it. */
static void waveshare_spot(int x, int y, int *index, uint8_t *mask)
{
    int inv_y = H - 1 - y;
    *index = (x >> 1) * (H >> 2) + (inv_y >> 2);
    *mask = (uint8_t)(1u << (7 - (((inv_y & 3) << 1) | (x & 1))));
}

static bool pixel_white(const uint8_t *buf, int x, int y)
{
    return (buf[y * (W / 8) + (x >> 3)] & (0x80 >> (x & 7))) != 0;
}

static void test_bring_up_once(void)
{
    reset_log();
    CHECK(fos_rlcd_st7305_init() == 0, "init succeeds");
    CHECK(g_resets == 1, "one reset pulse, got %d", g_resets);
    CHECK(count_command(0x11) == 1 && count_command(0x29) == 1, "sleep out and display on");
    CHECK(g_commands[0] == 0xD6 && g_commands[g_command_count - 1] == 0x29, "Waveshare's order: NVM load .. on");
    CHECK(count_command(0x21) == 1 && count_command(0x38) == 1, "inverted (set = white), high power mode");
    CHECK(g_slept_ms >= 300, "the waits after reset and sleep out (%lu ms)", (unsigned long)g_slept_ms);
    CHECK(g_lost == 0 && g_cs == 1, "every byte under CS, CS high after");

    reset_log();
    CHECK(fos_rlcd_st7305_init() == 0, "again: succeeds");
    CHECK(g_command_count == 0 && g_resets == 0, "again: nothing sent (a reset would blank the glass)");
}

static void test_picture_layout(void)
{
    uint8_t *buf = malloc(RAM_BYTES);
    srand(7);
    for (int i = 0; i < RAM_BYTES; i++) buf[i] = (uint8_t)rand();
    reset_log();
    fos_rlcd_st7305_display(buf);
    CHECK(g_command_count == 3 && g_commands[0] == 0x2A && g_commands[1] == 0x2B && g_commands[2] == 0x2C,
          "window then RAM write");
    CHECK(g_data_len == RAM_BYTES, "the whole RAM: %d bytes", g_data_len);
    CHECK(g_lost == 0 && g_cs == 1, "every byte under CS, CS high after");
    int wrong = 0;
    for (int y = 0; y < H; y++) {
        for (int x = 0; x < W; x++) {
            int index;
            uint8_t mask;
            waveshare_spot(x, y, &index, &mask);
            bool white = (g_data[index] & mask) != 0;
            if (white != pixel_white(buf, x, y) && wrong++ < 5) {
                printf("  pixel %d,%d: sent %s\n", x, y, white ? "white" : "black");
            }
        }
    }
    CHECK(wrong == 0, "every pixel where Waveshare's formula puts it (%d wrong)", wrong);

    /* The corners: one black pixel each on white. */
    const int corners[4][2] = {{0, 0}, {W - 1, 0}, {0, H - 1}, {W - 1, H - 1}};
    for (int c = 0; c < 4; c++) {
        memset(buf, 0xFF, RAM_BYTES);
        buf[corners[c][1] * (W / 8) + (corners[c][0] >> 3)] &= (uint8_t)~(0x80 >> (corners[c][0] & 7));
        reset_log();
        fos_rlcd_st7305_display(buf);
        int index;
        uint8_t mask;
        waveshare_spot(corners[c][0], corners[c][1], &index, &mask);
        int black_bytes = 0;
        for (int i = 0; i < RAM_BYTES; i++) black_bytes += g_data[i] != 0xFF;
        CHECK(black_bytes == 1 && g_data[index] == (uint8_t)~mask, "corner %d,%d: one bit in byte %d",
              corners[c][0], corners[c][1], index);
    }
    free(buf);
}

static void test_clear_and_sleep(void)
{
    reset_log();
    fos_rlcd_st7305_clear();
    int white = 0;
    for (int i = 0; i < g_data_len && i < RAM_BYTES; i++) white += g_data[i] == 0xFF;
    CHECK(g_data_len == RAM_BYTES && white == RAM_BYTES, "clear: the whole RAM white");
    reset_log();
    fos_rlcd_st7305_sleep();
    CHECK(g_command_count == 0 && g_resets == 0, "sleep keeps the picture: nothing sent");
}

int main(void)
{
    g_data = malloc(RAM_BYTES + 16);
    test_bring_up_once();
    test_picture_layout();
    test_clear_and_sleep();
    free(g_data);
    printf("%s: %d checks, %d failures\n", g_failures ? "FAILED" : "ok", g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}
