#include "fos_gauge.h"

#include <string.h>

void fos_gauge_decode(uint16_t voltage_mv, uint16_t soc, int16_t current_ma, uint16_t status,
                      fos_gauge_status_t *out)
{
    memset(out, 0, sizeof(*out));
    out->present = (status & FOS_GAUGE_STATUS_BATTPRES) != 0;
    out->mv = out->present ? voltage_mv : 0;
    /* A gauge with no cell, or one that has not taken a first reading,
     * reports no charge: the caller's "no battery" path, not 0 %. */
    out->pct = out->present && voltage_mv > 0 && soc <= 100 ? (int)soc : -1;
    out->current_ma = current_ma;
    /* DSG is the gauge's DISCHARGE mode, not every current out of the cell
     * (FOS_GAUGE_DEAD_BAND_MA): the current says the rest. */
    out->discharging = out->present &&
                       ((status & FOS_GAUGE_STATUS_DSG) != 0 || current_ma <= -FOS_GAUGE_DEAD_BAND_MA);
    out->full = out->present && (status & FOS_GAUGE_STATUS_FC) != 0;
    /* Charging is current flowing into the cell. The DSG flag alone is not
     * the inverse: a full cell on USB neither charges nor discharges. */
    out->charging = out->present && current_ma >= FOS_GAUGE_DEAD_BAND_MA;
}

bool fos_gauge_on_input(const fos_gauge_status_t *g, bool may_be_asleep_on_cell)
{
    if (g->discharging) return false;
    if (g->charging || g->input_seen) return true;
    return !may_be_asleep_on_cell;
}

/* REG01: [6:5] 0 standby, 1 charging, 2 discharging; [2:0] 0 trickle,
 * 1 pre-charge, 2 constant current, 3 constant voltage, 4 done, 5 idle. */
#define AXP2101_STATUS2_DIRECTION(v) (((v) >> 5) & 0x03)
#define AXP2101_STATUS2_CHARGE_STATE(v) ((v) & 0x07)
#define AXP2101_DIRECTION_CHARGING 1
#define AXP2101_CHARGE_DONE 4

void fos_gauge_decode_axp2101(uint8_t status1, uint8_t status2, uint8_t vbat_h, uint8_t vbat_l,
                              uint8_t soc, fos_gauge_status_t *out)
{
    memset(out, 0, sizeof(*out));
    out->present = (status1 & FOS_AXP2101_STATUS1_BATTERY) != 0;
    int mv = ((vbat_h & 0x1F) << 8) | vbat_l;
    out->mv = out->present ? mv : 0;
    /* As the BQ27220's: no cell, or an ADC that has not sampled yet, is no
     * charge reading rather than 0 %. */
    out->pct = out->present && mv > 0 && soc <= 100 ? (int)soc : -1;
    bool vbus_good = (status1 & FOS_AXP2101_STATUS1_VBUS_GOOD) != 0;
    /* Not the direction bits: a board on USB drawing more than the input
     * limit tops up from the cell and reads "discharging" for a moment, and
     * that frame is still on its desk, not on battery. */
    out->discharging = out->present && !vbus_good;
    out->input_seen = out->present && vbus_good;
    out->charging = out->present && vbus_good &&
                    AXP2101_STATUS2_DIRECTION(status2) == AXP2101_DIRECTION_CHARGING;
    out->full = out->present && vbus_good && AXP2101_STATUS2_CHARGE_STATE(status2) == AXP2101_CHARGE_DONE;
}

void fos_gauge_decode_cw2017(uint8_t vcell_h, uint8_t vcell_l, uint8_t soc, bool charging,
                             fos_gauge_status_t *out)
{
    memset(out, 0, sizeof(*out));
    /* 312.5 uV a step, rounded (the stock firmware's formula). */
    int raw = ((vcell_h & 0x3F) << 8) | vcell_l;
    int mv = (raw * 5 + 8) >> 4;
    out->present = mv > 0;
    out->mv = mv;
    out->pct = out->present && soc <= 100 ? (int)soc : -1;
    out->charging = out->present && charging;
    out->discharging = out->present && !charging;
}

bool fos_gauge_cw2017_running(uint8_t version)
{
    return (version & 0xFD) == 0x0D;
}

uint8_t fos_bq27220_block_sum(const uint8_t *block)
{
    uint8_t sum = (uint8_t)(block[0] + block[1]);
    for (unsigned i = 0; i < block[2]; i++) sum = (uint8_t)(sum + block[3 + i]);
    return (uint8_t)(0xFF - sum);
}

/* Design Capacity, in CEDV Profile 1 (the BQ27220 TRM, table 3-2). */
#define BQ27220_DM_DESIGN_CAPACITY 0x929Fu

int fos_bq27220_profile_design(const uint8_t *profile)
{
    for (const uint8_t *b = profile; b && b[2]; b += 3 + b[2]) {
        unsigned at = b[0] | (unsigned)b[1] << 8;
        if (at <= BQ27220_DM_DESIGN_CAPACITY && BQ27220_DM_DESIGN_CAPACITY + 2 <= at + b[2]) {
            const uint8_t *v = b + 3 + (BQ27220_DM_DESIGN_CAPACITY - at);
            return v[0] << 8 | v[1];
        }
    }
    return -1;
}

#ifdef ESP_PLATFORM
#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "fos_board.h"
#include "fos_config.h"
#include "fos_i2c.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

/* Something else could answer at 0x34: only a chip that says it is an
 * AXP2101 gets the enable writes below. -1 not asked yet. */
static int8_t s_axp2101_ok = -1;
static bool s_axp2101_enabled = false;

static bool axp2101_present(void)
{
    if (!fos_i2c_present(FOS_I2C_AXP2101)) return false;
    if (s_axp2101_ok < 0) {
        uint8_t id = 0;
        if (fos_i2c_read(FOS_I2C_AXP2101, FOS_AXP2101_REG_IC_TYPE, &id, 1) != ESP_OK) return false;
        s_axp2101_ok = id == FOS_AXP2101_CHIP_ID ? 1 : 0;
    }
    return s_axp2101_ok == 1;
}

/* The CW2017 (the XTEINK X4 Pro's): read only on a board that has its
 * cell's profile, which the chip loses with its power and reports 0 %
 * without. Its address is the CrowPanel watch's touch controller's too. */
static const fos_board_extras_t *cw2017_board(void)
{
    const fos_board_extras_t *board = fos_board_extras(fos_config()->hardware_preset);
    return board && board->cw2017_profile ? board : NULL;
}

static bool cw2017_present(void)
{
    return fos_i2c_present(FOS_I2C_CW2017) && cw2017_board() != NULL;
}

bool fos_gauge_present(void)
{
    return fos_i2c_present(FOS_I2C_BQ27220) || axp2101_present() || cw2017_present();
}

const char *fos_gauge_chip_name(void)
{
    if (fos_i2c_present(FOS_I2C_BQ27220)) return "bq27220";
    if (cw2017_present()) return "cw2017";
    return axp2101_present() ? "axp2101" : "none";
}

/* VERSION (0x00) to SOC_ALERT (0x0B) in one read: the chip moves to the
 * next register by itself, as the Linux driver's bulk reads of its CW2015
 * sibling rely on. */
#define CW2017_REGS 12

static esp_err_t cw2017_regs(uint8_t r[CW2017_REGS])
{
    return fos_i2c_read(FOS_I2C_CW2017, FOS_CW2017_REG_VERSION, r, CW2017_REGS);
}

/* Its calculation runs (MODE 0x00, a running version) and has a state of
 * charge. */
static bool cw2017_running(const uint8_t r[CW2017_REGS])
{
    return r[FOS_CW2017_REG_MODE] == 0x00 && fos_gauge_cw2017_running(r[FOS_CW2017_REG_VERSION]) &&
        r[FOS_CW2017_REG_SOC] <= 100;
}

/* MODE 0xF0, 0x30, 0x00, 20 ms apart, then the calculation's start (a
 * second at most) and a first state of charge (three). */
static esp_err_t cw2017_restart(void)
{
    static const uint8_t steps[] = {0xF0, 0x30, 0x00};
    for (size_t i = 0; i < sizeof(steps); i++) {
        esp_err_t err = fos_i2c_write(FOS_I2C_CW2017, FOS_CW2017_REG_MODE, &steps[i], 1);
        if (err != ESP_OK) return err;
        vTaskDelay(pdMS_TO_TICKS(20));
    }
    uint8_t r[CW2017_REGS];
    for (int tries = 0; tries < 40; tries++) {
        if (cw2017_regs(r) == ESP_OK && cw2017_running(r)) return ESP_OK;
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    return ESP_ERR_TIMEOUT;
}

/* The cell's profile loaded and the gauge running, as the stock firmware
 * leaves it: a read error is no mismatch, so a busy bus never starts a
 * profile write it cannot finish. Kept through the chip's deep sleep (the
 * gauge keeps its own power); asked again a second after a failure. */
static bool s_cw2017_ready = false;
static int64_t s_cw2017_tried_us = 0;

static esp_err_t cw2017_ensure(const uint8_t *profile)
{
    if (s_cw2017_ready) return ESP_OK;
    int64_t now = esp_timer_get_time();
    if (s_cw2017_tried_us && now - s_cw2017_tried_us < 1000000) return ESP_ERR_INVALID_STATE;
    s_cw2017_tried_us = now;
    uint8_t r[CW2017_REGS], stored[FOS_CW2017_BATINFO_LEN];
    esp_err_t err = cw2017_regs(r);
    if (err == ESP_OK) err = fos_i2c_read(FOS_I2C_CW2017, FOS_CW2017_REG_BATINFO, stored, sizeof(stored));
    if (err != ESP_OK) return err;
    bool restart = !cw2017_running(r);
    if (!(r[FOS_CW2017_REG_SOC_ALERT] & FOS_CW2017_UPDATE_FLAG) || memcmp(stored, profile, sizeof(stored)) != 0) {
        ESP_LOGI("fos_gauge", "cw2017: loading the cell's profile");
        /* fos_i2c_write takes 15 bytes at most. */
        for (int i = 0; err == ESP_OK && i < FOS_CW2017_BATINFO_LEN; i += 10) {
            err = fos_i2c_write(FOS_I2C_CW2017, (uint8_t)(FOS_CW2017_REG_BATINFO + i), profile + i, 10);
        }
        static const uint8_t loaded = FOS_CW2017_UPDATE_FLAG;
        if (err == ESP_OK) err = fos_i2c_write(FOS_I2C_CW2017, FOS_CW2017_REG_SOC_ALERT, &loaded, 1);
        if (err != ESP_OK) return err;
        vTaskDelay(pdMS_TO_TICKS(20));
        restart = true;
    }
    if (restart) err = cw2017_restart();
    s_cw2017_ready = err == ESP_OK;
    return err;
}

/* The charger's status pin, high while it charges: the only way this board
 * says an input is in. An input without a pull, configured once. */
static bool cw2017_charging(int pin)
{
    static bool s_configured = false;
    if (pin < 0) return false;
    if (!s_configured) {
        s_configured = true;
        gpio_set_direction((gpio_num_t)pin, GPIO_MODE_INPUT);
        gpio_set_pull_mode((gpio_num_t)pin, GPIO_FLOATING);
    }
    return gpio_get_level((gpio_num_t)pin) == 1;
}

static esp_err_t cw2017_read(fos_gauge_status_t *out)
{
    const fos_board_extras_t *board = cw2017_board();
    uint8_t r[CW2017_REGS];
    esp_err_t err = cw2017_ensure(board->cw2017_profile);
    if (err == ESP_OK) err = cw2017_regs(r);
    if (err != ESP_OK) return err;
    if (!cw2017_running(r)) {
        /* Asleep or restarted under us: the next read brings it back. */
        s_cw2017_ready = false;
        return ESP_ERR_INVALID_STATE;
    }
    fos_gauge_decode_cw2017(r[FOS_CW2017_REG_VCELL_H], r[FOS_CW2017_REG_VCELL_H + 1], r[FOS_CW2017_REG_SOC],
                            cw2017_charging(board->charge_pin), out);
    return ESP_OK;
}

/* Set `bit` in `reg` unless it already is. Whether it wrote. */
static esp_err_t axp2101_set_bit(uint8_t reg, uint8_t bit, bool *wrote)
{
    uint8_t value = 0;
    esp_err_t err = fos_i2c_read(FOS_I2C_AXP2101, reg, &value, 1);
    if (err != ESP_OK || (value & bit)) return err;
    value |= bit;
    err = fos_i2c_write(FOS_I2C_AXP2101, reg, &value, 1);
    if (err == ESP_OK) *wrote = true;
    return err;
}

/* The PMIC keeps them switched on through the ESP32's deep sleep, so on most
 * wakes this is three reads and no write. */
static esp_err_t axp2101_enable(void)
{
    if (s_axp2101_enabled) return ESP_OK;
    bool wrote = false;
    esp_err_t err = axp2101_set_bit(FOS_AXP2101_REG_ADC_CTRL, FOS_AXP2101_ADC_VBAT_ENABLE, &wrote);
    if (err == ESP_OK) err = axp2101_set_bit(FOS_AXP2101_REG_GAUGE_CTRL, FOS_AXP2101_GAUGE_ENABLE, &wrote);
    /* Without detection REG00 never says a cell is there, and the gauge's
     * numbers read as "no battery" (the PhotoPainter, 2026-11-06). */
    if (err == ESP_OK) err = axp2101_set_bit(FOS_AXP2101_REG_BATTERY_DET, FOS_AXP2101_BATTERY_DET_ENABLE, &wrote);
    if (err != ESP_OK) return err;
    /* A freshly enabled ADC has no sample yet: give it one conversion. */
    if (wrote) vTaskDelay(pdMS_TO_TICKS(20));
    s_axp2101_enabled = true;
    return ESP_OK;
}

static esp_err_t axp2101_read(fos_gauge_status_t *out)
{
    esp_err_t err = axp2101_enable();
    uint8_t status[2] = {0}, vbat[2] = {0}, soc = 0;
    if (err == ESP_OK) err = fos_i2c_read(FOS_I2C_AXP2101, FOS_AXP2101_REG_STATUS1, status, sizeof(status));
    if (err == ESP_OK) err = fos_i2c_read(FOS_I2C_AXP2101, FOS_AXP2101_REG_VBAT_H, vbat, sizeof(vbat));
    if (err == ESP_OK) err = fos_i2c_read(FOS_I2C_AXP2101, FOS_AXP2101_REG_BATTERY_PCT, &soc, 1);
    if (err != ESP_OK) return err;
    fos_gauge_decode_axp2101(status[0], status[1], vbat[0], vbat[1], soc, out);
    return ESP_OK;
}

esp_err_t fos_gauge_axp2101_raw(uint8_t out[8])
{
    static const uint8_t regs[8] = {
        FOS_AXP2101_REG_STATUS1, FOS_AXP2101_REG_STATUS2, FOS_AXP2101_REG_GAUGE_CTRL,
        FOS_AXP2101_REG_ADC_CTRL, FOS_AXP2101_REG_VBAT_H, FOS_AXP2101_REG_VBAT_L,
        FOS_AXP2101_REG_BATTERY_DET, FOS_AXP2101_REG_BATTERY_PCT,
    };
    if (!axp2101_present()) return ESP_ERR_NOT_FOUND;
    for (int i = 0; i < 8; i++) {
        esp_err_t err = fos_i2c_read(FOS_I2C_AXP2101, regs[i], &out[i], 1);
        if (err != ESP_OK) return err;
    }
    return ESP_OK;
}

static esp_err_t read_word(uint8_t command, uint16_t *out)
{
    uint8_t raw[2];
    esp_err_t err = fos_i2c_read(FOS_I2C_BQ27220, command, raw, sizeof(raw));
    if (err != ESP_OK) return err;
    *out = (uint16_t)(raw[0] | (raw[1] << 8));
    return ESP_OK;
}

esp_err_t fos_gauge_read(fos_gauge_status_t *out)
{
    if (!out) return ESP_ERR_INVALID_ARG;
    memset(out, 0, sizeof(*out));
    out->pct = -1;
    if (!fos_i2c_present(FOS_I2C_BQ27220)) {
        if (cw2017_present()) return cw2017_read(out);
        return axp2101_present() ? axp2101_read(out) : ESP_ERR_NOT_FOUND;
    }
    uint16_t voltage = 0, soc = 0, current = 0, status = 0;
    esp_err_t err = read_word(FOS_GAUGE_CMD_VOLTAGE, &voltage);
    if (err == ESP_OK) err = read_word(FOS_GAUGE_CMD_STATE_OF_CHARGE, &soc);
    if (err == ESP_OK) err = read_word(FOS_GAUGE_CMD_CURRENT, &current);
    if (err == ESP_OK) err = read_word(FOS_GAUGE_CMD_BATTERY_STATUS, &status);
    if (err != ESP_OK) return err;
    fos_gauge_decode(voltage, soc, (int16_t)current, status, out);
    /* Seeed set the Sticky's gauge up in tenths of a milliamp (README). */
    if (strcmp(fos_config()->hardware_preset, "seeed_reterminal_sticky") == 0) out->current_ma /= 10;
    return ESP_OK;
}

#define BQ27220_CMD_FULL_CHARGE_CAPACITY 0x12
#define BQ27220_CMD_DESIGN_CAPACITY 0x3C

esp_err_t fos_gauge_bq27220_capacity(uint16_t *design, uint16_t *full)
{
    if (!fos_i2c_present(FOS_I2C_BQ27220)) return ESP_ERR_NOT_FOUND;
    esp_err_t err = read_word(BQ27220_CMD_DESIGN_CAPACITY, design);
    return err == ESP_OK ? read_word(BQ27220_CMD_FULL_CHARGE_CAPACITY, full) : err;
}

#if CONFIG_IDF_TARGET_ESP32S31
/* Writing a BQ27220's profile, the way Espressif's driver does
 * (esp-iot-solution, components/sensors/battery_fuel_gauge/bq27220,
 * Apache-2.0) and the TRM (SLUUBD4A) section 2 says. OperationStatus():
 * the security mode in bits 2:1 (3 sealed, 2 unsealed, 1 full access),
 * INITCOMP bit 5, CFGUPDATE bit 10. */
#define BQ_OPERATION_STATUS 0x3A
#define BQ_SELECT 0x3E   /* MACDataSelect: a data memory address, then its bytes */
#define BQ_DATA_SUM 0x60 /* MACDataSum, then MACDataLen */
#define BQ_SEC_MASK (3u << 1)
#define BQ_SEC_FULL (1u << 1)
#define BQ_SEC_SEALED (3u << 1)
#define BQ_INITCOMP (1u << 5)
#define BQ_CFGUPDATE (1u << 10)

/* A Control() subcommand, and the 10 ms the gauge wants before the next. */
static void bq_control(uint16_t subcommand)
{
    const uint8_t word[2] = {(uint8_t)subcommand, (uint8_t)(subcommand >> 8)};
    fos_i2c_write(FOS_I2C_BQ27220, 0x00, word, sizeof(word));
    vTaskDelay(pdMS_TO_TICKS(10));
}

/* OperationStatus() & mask == want, asked twice a second (a standard
 * command's limit) for `ms` at most. */
static esp_err_t bq_wait(uint16_t mask, uint16_t want, int ms)
{
    for (int waited = 0;; waited += 500) {
        uint16_t status = 0;
        esp_err_t err = read_word(BQ_OPERATION_STATUS, &status);
        if (err == ESP_OK && (status & mask) == want) return ESP_OK;
        if (waited >= ms) return err != ESP_OK ? err : ESP_ERR_TIMEOUT;
        vTaskDelay(pdMS_TO_TICKS(500));
    }
}

/* The unseal keys (TI's, which the Mosaico's gauge keeps), sent only while
 * it is sealed: sent to an unsealed gauge they count as wrong full-access
 * keys and lock it out for seconds. */
static esp_err_t bq_unseal(void)
{
    for (int tries = 0;; tries++) {
        uint16_t status = 0;
        esp_err_t err = read_word(BQ_OPERATION_STATUS, &status);
        if (err != ESP_OK) return err;
        if ((status & BQ_SEC_MASK) != BQ_SEC_SEALED) return ESP_OK;
        if (tries == 6) return ESP_ERR_INVALID_STATE;
        if (tries) vTaskDelay(pdMS_TO_TICKS(500));
        bq_control(0x0414);
        bq_control(0x3672);
    }
}

/* One block into the data memory: its address and bytes, then the checksum
 * and the length that commit them. */
static esp_err_t bq_write_block(const uint8_t *block)
{
    uint8_t frame[2 + 13];
    if (block[2] > 13) return ESP_ERR_INVALID_SIZE;
    memcpy(frame, block, 2);
    memcpy(frame + 2, block + 3, block[2]);
    esp_err_t err = fos_i2c_write(FOS_I2C_BQ27220, BQ_SELECT, frame, 2 + block[2]);
    vTaskDelay(pdMS_TO_TICKS(10));
    const uint8_t commit[2] = {fos_bq27220_block_sum(block), (uint8_t)(block[2] + 4)};
    if (err == ESP_OK) err = fos_i2c_write(FOS_I2C_BQ27220, BQ_DATA_SUM, commit, sizeof(commit));
    vTaskDelay(pdMS_TO_TICKS(10));
    return err;
}

/* The block as the gauge holds it, against the profile's. Only the address
 * is read until the gauge echoes it: a longer read before the block is in
 * moves the gauge on to the next one (Espressif's driver). */
static esp_err_t bq_check_block(const uint8_t *block)
{
    unsigned address = block[0] | (unsigned)block[1] << 8;
    uint8_t got[2 + 13];
    if (block[2] > 13) return ESP_ERR_INVALID_SIZE;
    esp_err_t err = fos_i2c_write(FOS_I2C_BQ27220, BQ_SELECT, block, 2);
    for (int i = 0; err == ESP_OK && i < 20; i++) {
        vTaskDelay(1);
        err = fos_i2c_read(FOS_I2C_BQ27220, BQ_SELECT, got, 2);
        if (err != ESP_OK || (got[0] | (unsigned)got[1] << 8) != address) continue;
        err = fos_i2c_read(FOS_I2C_BQ27220, BQ_SELECT, got, 2 + block[2]);
        if (err != ESP_OK) break;
        if ((got[0] | (unsigned)got[1] << 8) == address) {
            return memcmp(got + 2, block + 3, block[2]) == 0 ? ESP_OK : ESP_ERR_INVALID_RESPONSE;
        }
        err = fos_i2c_write(FOS_I2C_BQ27220, BQ_SELECT, block, 2);
    }
    return err != ESP_OK ? err : ESP_ERR_TIMEOUT;
}

static esp_err_t bq_write_profile(const uint8_t *profile)
{
    uint16_t status = 0;
    esp_err_t err = read_word(BQ_OPERATION_STATUS, &status);
    /* Somebody else's update under way: leave it be. */
    if (err == ESP_OK && (status & BQ_CFGUPDATE)) err = ESP_ERR_INVALID_STATE;
    if (err == ESP_OK) err = bq_unseal();
    if (err != ESP_OK) return err;
    bq_control(0xFFFF);
    bq_control(0xFFFF);
    err = bq_wait(BQ_SEC_MASK, BQ_SEC_FULL, 2000);
    bool updating = false;
    if (err == ESP_OK) {
        bq_control(0x0090); /* ENTER_CFG_UPDATE: a second, says the TRM */
        updating = true;
        vTaskDelay(pdMS_TO_TICKS(1100));
        err = bq_wait(BQ_CFGUPDATE, BQ_CFGUPDATE, 2000);
    }
    for (const uint8_t *b = profile; err == ESP_OK && b[2]; b += 3 + b[2]) err = bq_write_block(b);
    for (const uint8_t *b = profile; err == ESP_OK && b[2]; b += 3 + b[2]) err = bq_check_block(b);
    if (err == ESP_OK) {
        bq_control(0x0091); /* EXIT_CFG_UPDATE_REINIT: gauging starts again on the profile */
        err = bq_wait(BQ_CFGUPDATE | BQ_INITCOMP, BQ_INITCOMP, 3000);
        updating = err != ESP_OK;
    }
    if (updating) {
        bq_control(0x0092); /* EXIT_CFG_UPDATE, the profile not taken */
        bq_wait(BQ_CFGUPDATE, 0, 2000);
    }
    /* Sealed again, as the maker's firmware leaves it. */
    bq_control(0x0030);
    esp_err_t sealed = bq_wait(BQ_SEC_MASK, BQ_SEC_SEALED, 2000);
    return err != ESP_OK ? err : sealed;
}

void fos_gauge_load_profile(void)
{
    const fos_board_extras_t *board = fos_board_extras(fos_config()->hardware_preset);
    if (!board || !board->bq27220_profile || !fos_i2c_present(FOS_I2C_BQ27220)) return;
    int want = fos_bq27220_profile_design(board->bq27220_profile);
    uint16_t design = 0, soc = 0;
    if (read_word(BQ27220_CMD_DESIGN_CAPACITY, &design) != ESP_OK || design == want) return;
    ESP_LOGW("fos_gauge", "bq27220: design capacity %u mAh, not the cell's %d: loading its profile", design, want);
    esp_err_t err = bq_write_profile(board->bq27220_profile);
    if (err == ESP_OK) err = read_word(BQ27220_CMD_DESIGN_CAPACITY, &design);
    if (err == ESP_OK) err = read_word(FOS_GAUGE_CMD_STATE_OF_CHARGE, &soc);
    if (err == ESP_OK) {
        ESP_LOGI("fos_gauge", "bq27220: profile loaded, design capacity %u mAh, %u%%", design, soc);
    } else {
        ESP_LOGE("fos_gauge", "bq27220: profile not loaded: %s", esp_err_to_name(err));
    }
}
#endif
#endif /* ESP_PLATFORM */
