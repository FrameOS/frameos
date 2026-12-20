/*
 * The battery fuel gauge: a TI BQ27220 (I2C 0x55) on the Seeed reTerminal
 * Sticky, whose 750 mAh cell has no divider to an ADC pin — the gauge is the
 * only way to read it. It answers what the divider boards work out from a
 * voltage curve (fos_battery.c) and what they cannot know at all: the
 * cell's voltage and state of charge as the gauge's coulomb counter sees
 * them, and whether the cell is being discharged right now — which is the
 * power decision's "on battery" (fos_power.c takes `usb_power`), the same
 * question the E-series' charger answers (fos_charger.c).
 *
 * The Waveshare PhotoPainter has no divider either, but its X-Powers AXP2101
 * PMIC (I2C 0x34, the chip that also switches the panel's EPD_VCC,
 * components/frameos_display/photo_painter_pmic.c) carries a fuel gauge of
 * its own: the same status, read from its registers instead of the TI
 * commands. Whichever of the two answered is "the gauge" to the callers.
 *
 * The decodes are pure (main/tests/test_fos_i2c_devices.c argues with them);
 * the reads go through fos_i2c.c. The BQ27220's configuration is the board
 * maker's: FrameOS reads it, and writes only the battery profile of a board
 * whose maker's firmware loads one at every start (the ESP-Mosaico's,
 * fos_board_extras' `bq27220_profile`), because the gauge keeps it in RAM
 * and is back on TI's defaults whenever its cell has run flat. The
 * AXP2101 can boot with its gauge, battery detection and battery-voltage ADC
 * off, so the first read switches the three on (REG18 bit 3, REG68 bit 0,
 * REG30 bit 0) and touches nothing else.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

/* Standard commands (the BQ27220 technical reference, "Standard Data
 * Commands"): two bytes each, little-endian. */
#define FOS_GAUGE_CMD_VOLTAGE 0x08        /* mV */
#define FOS_GAUGE_CMD_BATTERY_STATUS 0x0A /* flags, below */
#define FOS_GAUGE_CMD_CURRENT 0x0C        /* mA, signed, positive = charging */
#define FOS_GAUGE_CMD_STATE_OF_CHARGE 0x2C /* percent */

/* BatteryStatus() bits. */
#define FOS_GAUGE_STATUS_DSG (1u << 0)      /* in DISCHARGE mode (below) */
#define FOS_GAUGE_STATUS_BATTPRES (1u << 3) /* a cell is connected */
#define FOS_GAUGE_STATUS_FC (1u << 9)       /* fully charged */
/* A current this far either way is the cell charging or running the board;
 * inside it, a full cell on USB, or noise. The BQ27220 sets
 * BatteryStatus()[DSG] in its DISCHARGE mode alone (SLUUBD4A 3.7: "CHARGING
 * or RELAXATION mode when clear"), which it enters past its Dsg Current
 * Threshold (60 mA by default) and leaves for RELAXATION under its Quit
 * Current (40 mA): a frame idling on its cell reads "not discharging", and
 * was taken to be on USB, so a Sticky set to sleep on battery stayed up with
 * its radio on until the cell was flat (2026-12-19). The current says it. */
#define FOS_GAUGE_DEAD_BAND_MA 5
/* How long after a wake a reading may still be the sleep's: a gauge that saw
 * microamps for a while has gone to its own SLEEP mode (under 10 mA), whose
 * sampling SLUUBD4A 5.5.2 does not give (its Sleep Current Time and Sleep
 * Voltage Time are 20 s). */
#define FOS_GAUGE_STALE_AFTER_WAKE_MS 30000

/* AXP2101 registers (X-Powers datasheet; the same map as XPowersLib). */
#define FOS_AXP2101_REG_STATUS1 0x00       /* bit 5 VBUS good, bit 3 battery present */
#define FOS_AXP2101_REG_STATUS2 0x01       /* [6:5] current direction, [2:0] charge state */
#define FOS_AXP2101_REG_IC_TYPE 0x03       /* 0x4A for an AXP2101 */
#define FOS_AXP2101_REG_GAUGE_CTRL 0x18    /* bit 3 fuel gauge enable */
#define FOS_AXP2101_REG_ADC_CTRL 0x30      /* bit 0 battery voltage measurement enable */
#define FOS_AXP2101_REG_VBAT_H 0x34        /* VBAT [12:8] in bits 4:0, mV */
#define FOS_AXP2101_REG_VBAT_L 0x35        /* VBAT [7:0] */
#define FOS_AXP2101_REG_BATTERY_DET 0x68   /* bit 0 battery detection enable */
#define FOS_AXP2101_REG_BATTERY_PCT 0xA4   /* the gauge's state of charge, percent */
#define FOS_AXP2101_CHIP_ID 0x4A

/* CellWise CW2017 registers (FreeInk's BatteryMonitor.cpp, read back from
 * the XTEINK X4 Pro's stock firmware). */
#define FOS_CW2017_REG_VERSION 0x00   /* 0xA0 while it starts; 0x0D / 0x0F running */
#define FOS_CW2017_REG_VCELL_H 0x02   /* a 14-bit cell voltage, big-endian over 0x02/0x03 */
#define FOS_CW2017_REG_SOC 0x04       /* percent */
#define FOS_CW2017_REG_MODE 0x08      /* 0x00 running; 0xF0, 0x30, 0x00 restarts it */
#define FOS_CW2017_REG_SOC_ALERT 0x0B /* bit 7: a battery profile is loaded */
#define FOS_CW2017_REG_BATINFO 0x10   /* the 80-byte profile, 0x10..0x5F */
#define FOS_CW2017_BATINFO_LEN 80
#define FOS_CW2017_UPDATE_FLAG 0x80

#define FOS_AXP2101_STATUS1_VBUS_GOOD (1u << 5)
#define FOS_AXP2101_STATUS1_BATTERY (1u << 3)
#define FOS_AXP2101_GAUGE_ENABLE (1u << 3)
#define FOS_AXP2101_ADC_VBAT_ENABLE (1u << 0)
#define FOS_AXP2101_BATTERY_DET_ENABLE (1u << 0)

typedef struct {
    int mv;          /* the cell's voltage; 0 without a reading */
    int pct;         /* state of charge 0..100; -1 without one */
    int current_ma;  /* positive while charging, negative while discharging; 0
                      * from the AXP2101, which does not measure it */
    bool present;    /* a cell is connected */
    bool discharging;
    bool charging;   /* current flowing in: an input is powering the board */
    bool full;
    bool input_seen; /* the chip sees the input itself (the AXP2101's VBUS):
                      * not discharging is on the input, whatever the cell does */
} fos_gauge_status_t;

/* The four words to a status; pure. A voltage of 0 or no cell leaves pct at
 * -1 so a board with the gauge but no cell reads like a board without one. */
void fos_gauge_decode(uint16_t voltage_mv, uint16_t soc, int16_t current_ma, uint16_t status,
                      fos_gauge_status_t *out);
/* Whether the board runs off its input, by a gauge alone (a board with no
 * charger to ask: the reTerminal Sticky); pure. Current out of the cell is no,
 * current into it, or an input the chip sees, is yes. A reading with neither
 * is yes (a full cell on USB), unless `may_be_asleep_on_cell`: the board woke from a sleep it began on the
 * cell less than FOS_GAUGE_STALE_AFTER_WAKE_MS ago, and a gauge still asleep
 * reports the sleep. Then it is no, so a wake check on the cell goes back to
 * sleep at once: the other way it took the cell for USB, stayed up, and took
 * the next reading for the cable coming out, which keeps a frame up as a
 * touch does. A full cell plugged in during the sleep reads as the cell until
 * a key wakes it: the safe side. */
bool fos_gauge_on_input(const fos_gauge_status_t *g, bool may_be_asleep_on_cell);
/* The AXP2101's registers to the same status; pure. `vbat_h` / `vbat_l` are
 * REG34 / REG35 as read, `soc` REG A4. "Discharging" is the cell with no
 * input behind it (VBUS not good): what the callers take as "on battery". */
void fos_gauge_decode_axp2101(uint8_t status1, uint8_t status2, uint8_t vbat_h, uint8_t vbat_l,
                              uint8_t soc, fos_gauge_status_t *out);
/* The CW2017's to the same status; pure. It cannot tell whether an input
 * powers the board: `charging` is the charger's status pin (the X4 Pro's
 * GPIO21, high while it charges), and a cell that is not charging reads as
 * on battery, a full one on USB included. */
void fos_gauge_decode_cw2017(uint8_t vcell_h, uint8_t vcell_l, uint8_t soc, bool charging,
                             fos_gauge_status_t *out);
/* The version register says its calculation runs (not 0xA0, starting). */
bool fos_gauge_cw2017_running(uint8_t version);
/* A BQ27220 profile's block (fos_board.h `bq27220_profile`: its address low
 * byte first, its length, its bytes): the checksum MACDataSum() takes for it,
 * 0xFF less the sum of the address and the bytes. Pure. */
uint8_t fos_bq27220_block_sum(const uint8_t *block);
/* The Design Capacity (data memory 0x929F, mAh) a profile writes, -1 for a
 * profile without it. Pure. */
int fos_bq27220_profile_design(const uint8_t *profile);

#ifdef ESP_PLATFORM
#include "esp_err.h"
#include "sdkconfig.h"
/* Whether a gauge answered on an I2C bus (fos_i2c_init ran): a BQ27220, or
 * an AXP2101 that gave its chip id. */
bool fos_gauge_present(void);
/* "bq27220", "axp2101", or "none": for the console and the status page. */
const char *fos_gauge_chip_name(void);
/* The AXP2101's registers behind a reading, for the console: REG00 REG01
 * REG18 REG30 REG34 REG35 REG68 REG A4, in that order. */
esp_err_t fos_gauge_axp2101_raw(uint8_t out[8]);
/* Read and decode. ESP_ERR_NOT_FOUND without a gauge. */
esp_err_t fos_gauge_read(fos_gauge_status_t *out);
/* A BQ27220's DesignCapacity() and FullChargeCapacity(), as the gauge
 * counts them (mAh on the Mosaico), for the console. */
esp_err_t fos_gauge_bq27220_capacity(uint16_t *design, uint16_t *full);
/* At start, after fos_i2c_init: a board with a BQ27220 profile whose gauge
 * reports another Design Capacity gets the profile written (unsealed, in
 * CONFIG UPDATE, read back, the gauge started again on it, sealed). One read
 * when it is there already; a few seconds when it is written, which is once
 * after the cell ran flat. Only the S31's image has a board with one. */
#if CONFIG_IDF_TARGET_ESP32S31
void fos_gauge_load_profile(void);
#else
static inline void fos_gauge_load_profile(void) {}
#endif
#endif
