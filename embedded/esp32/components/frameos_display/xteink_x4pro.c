/* The XTEINK X4 Pro's glass: the probe that says which controller a batch
 * has, and the UC8179 and UC8279 drivers (xteink_x4pro.h). Each command
 * sequence is FreeInk's port of the stock firmware's, byte for byte
 * (Uc8179Driver.cpp, Uc8279X4Driver.cpp, XteinkDetect.cpp); untested here
 * on the glass itself. */
#include "xteink_x4pro.h"

#include <string.h>

#include "driver/gpio.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "DEV_Config.h"
#include "EPD_4in26.h"

static const char *TAG = "x4pro";

#define X4PRO_WIDTH 800
#define X4PRO_HEIGHT 480
#define X4PRO_ROW_BYTES (X4PRO_WIDTH / 8)
/* Both UltraChip parts address 800x600; 480 of the gates are the glass. */
#define X4PRO_GATES 600
/* The UC8279's glass starts at gate 120; the UC8179's at gate 0, its rows
 * the other way round. */
#define UC8279_GATE_OFFSET 120

/* UltraChip commands. */
#define UC_PSR 0x00
#define UC_PFS 0x03
#define UC_PON 0x04
#define UC_POF 0x02
#define UC_BTST 0x06
#define UC_DSLP 0x07
#define UC_DTM1 0x10 /* the old picture */
#define UC_DRF 0x12
#define UC_DTM2 0x13 /* the new one */
#define UC_PLL 0x30
#define UC_CDI 0x50
#define UC_TRES 0x61
#define UC_GSST 0x65
#define UC_VER 0x70
#define UC_FLG 0x71
#define UC_PTL 0x90
#define UC_PTIN 0x91
#define UC_PTOUT 0x92
#define UC_CCSET 0xE0
#define UC_GATE_SCAN 0xE1
#define UC_PWS 0xE3
#define UC_TSSET 0xE5

/* ---- The probe ---------------------------------------------------------- */

/* What the boot before a deep sleep found: -1 not probed. The glass does
 * not change while the chip sleeps. */
RTC_DATA_ATTR static int8_t s_kept_controller = -1;

typedef struct {
    int sck, mosi, cs, dc, rst, busy;
} probe_pins_t;

static void probe_tick(void)
{
    esp_rom_delay_us(1); /* ~500 kHz: the controller's read timing with room */
}

static void probe_output(int pin, int level)
{
    gpio_set_direction((gpio_num_t)pin, GPIO_MODE_OUTPUT);
    gpio_set_level((gpio_num_t)pin, level);
}

/* A byte clocked out on the data line (`read` false) or in from it, most
 * significant bit first: the bit is set or sampled half a tick before SCK
 * rises. */
static uint8_t probe_byte(const probe_pins_t *p, uint8_t value, bool read)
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

/* A command with D/C low, then its answer on the same data line, read with
 * D/C high and the line pulled up (the controller's three-wire read). */
static void probe_command_read(const probe_pins_t *p, uint8_t command, uint8_t *out, int len)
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

static void probe_wait_ms(int ms)
{
    if (ms <= 2) esp_rom_delay_us((uint32_t)ms * 1000u);
    else vTaskDelay(pdMS_TO_TICKS(ms) ? pdMS_TO_TICKS(ms) : 1);
}

/* One pass: a reset holding RST low `rst_low_ms`, then FLG and VER. */
static void probe_pass(const probe_pins_t *p, uint8_t ver[5], uint8_t *flg, int rst_low_ms)
{
    probe_output(p->cs, 1);
    probe_output(p->sck, 0);
    probe_output(p->dc, 0);
    probe_output(p->mosi, 0);
    if (p->busy >= 0) gpio_set_direction((gpio_num_t)p->busy, GPIO_MODE_INPUT);
    if (p->rst >= 0) {
        gpio_hold_dis((gpio_num_t)p->rst);
        probe_output(p->rst, 1);
        probe_wait_ms(2);
        gpio_set_level((gpio_num_t)p->rst, 0);
        probe_wait_ms(rst_low_ms);
        gpio_set_level((gpio_num_t)p->rst, 1);
    }
    probe_wait_ms(30);
    probe_command_read(p, UC_FLG, flg, 1);
    probe_command_read(p, UC_VER, ver, 5);
}

static void probe_release(const probe_pins_t *p)
{
    gpio_set_direction((gpio_num_t)p->sck, GPIO_MODE_INPUT);
    gpio_set_direction((gpio_num_t)p->mosi, GPIO_MODE_INPUT);
    gpio_set_direction((gpio_num_t)p->dc, GPIO_MODE_INPUT);
    /* Pulled up: the panel stays deselected until the SPI bus has it. */
    gpio_set_direction((gpio_num_t)p->cs, GPIO_MODE_INPUT);
    gpio_set_pull_mode((gpio_num_t)p->cs, GPIO_PULLUP_ONLY);
    if (p->rst >= 0) gpio_set_direction((gpio_num_t)p->rst, GPIO_MODE_INPUT);
}

fos_x4pro_controller_t fos_x4pro_detect(int sck, int mosi, int cs, int dc, int rst, int busy)
{
    if (s_kept_controller >= FOS_X4PRO_SSD1677 && s_kept_controller <= FOS_X4PRO_UC8279) {
        return (fos_x4pro_controller_t)s_kept_controller;
    }
    if (sck < 0 || mosi < 0 || cs < 0 || dc < 0) return FOS_X4PRO_SSD1677;
    const probe_pins_t pins = {sck, mosi, cs, dc, rst, busy};
    uint8_t ver1[5] = {0}, ver2[5] = {0}, flg1 = 0, flg2 = 0;
    probe_pass(&pins, ver1, &flg1, 1);
    probe_wait_ms(2);
    probe_pass(&pins, ver2, &flg2, fos_x4pro_second_reset_ms(ver1, flg1));
    probe_release(&pins);
    fos_x4pro_controller_t controller = fos_x4pro_verdict(ver1, flg1, ver2, flg2);
    ESP_LOGW(TAG, "glass: FLG %02x/%02x VER %02x %02x %02x %02x %02x / %02x %02x %02x %02x %02x: %s", flg1, flg2,
             ver1[0], ver1[1], ver1[2], ver1[3], ver1[4], ver2[0], ver2[1], ver2[2], ver2[3], ver2[4],
             fos_x4pro_panel_name(controller));
    s_kept_controller = (int8_t)controller;
    return controller;
}

/* ---- The SSD1677 batches ------------------------------------------------ */

int fos_x4pro_ssd1677_init(void)
{
    EPD_4in26_Init();
    return 0;
}

/* ---- The UltraChip batches ---------------------------------------------- */

static fos_x4pro_controller_t s_uc = FOS_X4PRO_UC8279;
static bool s_powered = false;        /* PON since the last POF */
static bool s_pending = false;        /* a waveform is running */
static bool s_pending_partial = false; /* ... inside PTIN, owed its PTOUT */

static void uc_command(UBYTE command)
{
    DEV_Digital_Write(EPD_DC_PIN, 0);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(command);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

static void uc_data(UBYTE value)
{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(value);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

static void uc_send(UBYTE command, const UBYTE *data, int len)
{
    uc_command(command);
    for (int i = 0; i < len; i++) uc_data(data[i]);
}

/* A sequence of commands as bytes, each its command, its data's length and
 * its data, ended by UC_END: a table walked by one loop, where a call a
 * command cost flash. */
#define UC_END 0xFF

static void uc_run(const UBYTE *seq)
{
    for (; seq[0] != UC_END; seq += 2 + seq[1]) uc_send(seq[0], seq + 2, seq[1]);
}

/* BUSY_N is low while the controller works. A command sent before it is
 * high again can be dropped (FreeInk's note on these parts). */
static void uc_wait(void)
{
    DEV_Busy_Wait("x4pro", 0, 10);
}

/* The waveform the last refresh started: waited for before the panel's next
 * use, so the render goes on while the glass changes. */
static void uc_finish(void)
{
    if (!s_pending) return;
    uc_wait();
    if (s_pending_partial) uc_command(UC_PTOUT);
    if (s_uc == FOS_X4PRO_UC8179) {
        static const UBYTE idle[] = {0xA9, 0x07}; /* the border floats again */
        uc_send(UC_CDI, idle, sizeof(idle));
    }
    s_pending = false;
    s_pending_partial = false;
}

static void uc_power_on(void)
{
    if (s_powered) return;
    uc_command(UC_PON);
    uc_wait();
    s_powered = true;
}

static void uc_power_off(void)
{
    uc_finish();
    if (!s_powered) return;
    uc_command(UC_POF);
    uc_wait();
    s_powered = false;
}

/* `count` rows of one byte. */
static void uc_rows(UBYTE fill, int count)
{
    static UBYTE row[X4PRO_ROW_BYTES];
    memset(row, fill, sizeof(row));
    while (count-- > 0) DEV_SPI_Write_nByte(row, sizeof(row));
}

/* One plane of the addressed 800x600: the picture's rows where the glass
 * is (`image` NULL: `fill`), white everywhere else. */
static void uc_plane(UBYTE command, const uint8_t *image, UBYTE fill)
{
    uc_command(command);
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    int before = s_uc == FOS_X4PRO_UC8279 ? UC8279_GATE_OFFSET : 0;
    uc_rows(0xFF, before);
    if (!image) {
        uc_rows(fill, X4PRO_HEIGHT);
    } else if (s_uc == FOS_X4PRO_UC8279) {
        DEV_SPI_Write_nByte((uint8_t *)image, (uint32_t)X4PRO_ROW_BYTES * X4PRO_HEIGHT);
    } else {
        for (int y = X4PRO_HEIGHT - 1; y >= 0; y--) {
            DEV_SPI_Write_nByte((uint8_t *)image + (size_t)y * X4PRO_ROW_BYTES, X4PRO_ROW_BYTES);
        }
    }
    uc_rows(0xFF, X4PRO_GATES - before - X4PRO_HEIGHT);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

static void uc_reset(void)
{
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(10);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    DEV_Delay_ms(10);
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(60);
}

/* The resolution both parts address (800x600) and the gate scan's start. */
#define UC_TRES_GSST                                                                                    \
    UC_TRES, 4, X4PRO_WIDTH >> 8, X4PRO_WIDTH & 0xFF, X4PRO_GATES >> 8, X4PRO_GATES & 0xFF, UC_GSST, 4, 0, 0, \
        0, 0

static const UBYTE k_uc8279_init[] = {
    UC_PSR, 2, 0x37, 0x4D, UC_TRES_GSST, UC_PFS, 1, 0x20, UC_PLL, 1, 0x0E, UC_GATE_SCAN, 1, 0x02, UC_END,
};
static const UBYTE k_uc8179_init[] = {
    UC_PSR, 2, 0x3F, 0x0A, UC_TRES_GSST, UC_PFS, 1, 0x20, UC_BTST, 4, 0x25, 0x25, 0x3C, 0x25,
    UC_GATE_SCAN, 1, 0x02, UC_PWS, 1, 0x22, UC_END,
};

static int uc_init(fos_x4pro_controller_t controller)
{
    uc_finish();
    s_uc = controller;
    s_powered = false;
    uc_reset();
    uc_run(controller == FOS_X4PRO_UC8279 ? k_uc8279_init : k_uc8179_init);
    return 0;
}

int fos_x4pro_uc8179_init(void)
{
    return uc_init(FOS_X4PRO_UC8179);
}

int fos_x4pro_uc8279_init(void)
{
    return uc_init(FOS_X4PRO_UC8279);
}

/* Start a refresh on the OTP waveforms: GC (`fast` false) drives every
 * pixel, DU (`fast`) only those whose old and new planes differ, inside a
 * partial window over the whole glass. Each part's is two sequences, before
 * PON and after it, the second ending in DRF. The PSR written after PON is
 * the one that latches (PON reloads the MTP), with REG clear: the OTP's
 * tables. The UC8279's partial window is its glass: x 0 to 799, gates 120
 * to 599. */
#define UC_DU UC_PFS, 1, 0x20, UC_GATE_SCAN, 1, 0x02
#define UC8279_PTL                                                                                      \
    UC_PTL, 9, 0x00, 0x00, (X4PRO_WIDTH - 1) >> 8, ((X4PRO_WIDTH - 1) | 0x07) & 0xFF, UC8279_GATE_OFFSET >> 8, \
        UC8279_GATE_OFFSET & 0xFF, (UC8279_GATE_OFFSET + X4PRO_HEIGHT - 1) >> 8,                         \
        (UC8279_GATE_OFFSET + X4PRO_HEIGHT - 1) & 0xFF, 0x01

static const UBYTE k_uc8279_gc[] = {UC_CDI, 1, 0x97, UC_CCSET, 1, 0x02, UC_TSSET, 1, 0x1E, UC_END};
static const UBYTE k_uc8279_du[] = {UC_CDI, 1, 0xD7, UC_CCSET, 1, 0x02, UC_TSSET, 1, 0x5A, UC_DU, UC_END};
static const UBYTE k_uc8279_gc_on[] = {UC_PSR, 2, 0x17, 0x4D, UC_DRF, 0, UC_END};
static const UBYTE k_uc8279_du_on[] = {UC_PTIN, 0, UC8279_PTL, UC_PSR, 2, 0x17, 0x4D, UC_DRF, 0, UC_END};
static const UBYTE k_uc8179_gc[] = {
    UC_CDI, 2, 0x29, 0x07, UC_CCSET, 1, 0x02, UC_TSSET, 1, 0x1E, UC_PSR, 2, 0x1F, 0x0A, UC_END,
};
static const UBYTE k_uc8179_du[] = {
    UC_CDI, 2, 0x29, 0x07, UC_CCSET, 1, 0x02, UC_TSSET, 1, 0x5A, UC_PSR, 2, 0x1F, 0x0A, UC_DU, UC_END,
};
static const UBYTE k_uc8179_gc_on[] = {UC_DRF, 0, UC_END};
/* The whole glass: no window on this part. */
static const UBYTE k_uc8179_du_on[] = {UC_PTIN, 0, UC_DRF, 0, UC_END};
/* [UC8279][fast][after PON] */
static const UBYTE *const k_uc_refresh[2][2][2] = {
    {{k_uc8179_gc, k_uc8179_gc_on}, {k_uc8179_du, k_uc8179_du_on}},
    {{k_uc8279_gc, k_uc8279_gc_on}, {k_uc8279_du, k_uc8279_du_on}},
};

static void uc_refresh(bool fast)
{
    const UBYTE *const *steps = k_uc_refresh[s_uc == FOS_X4PRO_UC8279][fast];
    uc_run(steps[0]);
    uc_power_on();
    uc_run(steps[1]);
    /* The waveform has begun once BUSY_N drops (50 ms at most). */
    for (int waited = 0; waited < 50 && DEV_Digital_Read(EPD_BUSY_PIN); waited += 10) DEV_Delay_ms(10);
    s_pending = true;
    s_pending_partial = fast;
}

/* A full refresh: GC from a white old plane, which drives every pixel
 * whatever the glass showed. */
void fos_x4pro_uc_display(uint8_t *image)
{
    uc_finish();
    uc_plane(UC_DTM2, image, 0xFF);
    uc_plane(UC_DTM1, NULL, 0xFF);
    uc_refresh(false);
}

/* White over black: every pixel moves, to white. */
void fos_x4pro_uc_clear(void)
{
    uc_finish();
    uc_plane(UC_DTM2, NULL, 0xFF);
    uc_plane(UC_DTM1, NULL, 0x00);
    uc_refresh(false);
}

void fos_x4pro_uc8179_partial_init(void)
{
    uc_init(FOS_X4PRO_UC8179);
}

void fos_x4pro_uc8279_partial_init(void)
{
    uc_init(FOS_X4PRO_UC8279);
}

/* A partial update: the picture on the glass as the old plane, so DU moves
 * only the pixels that change. */
void fos_x4pro_uc_partial_show(uint8_t *image, uint8_t *previous)
{
    uc_finish();
    uc_plane(UC_DTM1, previous, 0xFF);
    uc_plane(UC_DTM2, image, 0xFF);
    uc_refresh(true);
}

/* The analog supply off, the controller awake. */
void fos_x4pro_uc_rest(void)
{
    uc_power_off();
}

void fos_x4pro_uc_sleep(void)
{
    uc_power_off();
    static const UBYTE check = 0xA5;
    uc_send(UC_DSLP, &check, 1);
}
