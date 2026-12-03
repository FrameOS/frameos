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
    out->discharging = out->present && (status & FOS_GAUGE_STATUS_DSG) != 0;
    out->full = out->present && (status & FOS_GAUGE_STATUS_FC) != 0;
    /* Charging is current flowing into the cell. The DSG flag alone is not
     * the inverse: a full cell on USB neither charges nor discharges. */
    out->charging = out->present && current_ma > 0;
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
static const uint8_t *cw2017_profile(void)
{
    return fos_board_cw2017_profile(fos_config()->hardware_preset);
}

static bool cw2017_present(void)
{
    return fos_i2c_present(FOS_I2C_CW2017) && cw2017_profile() != NULL;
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

static esp_err_t cw2017_get(uint8_t reg, uint8_t *value)
{
    return fos_i2c_read(FOS_I2C_CW2017, reg, value, 1);
}

static esp_err_t cw2017_put(uint8_t reg, uint8_t value)
{
    return fos_i2c_write(FOS_I2C_CW2017, reg, &value, 1);
}

/* MODE 0xF0, 0x30, 0x00, 20 ms apart, then the calculation's start (a
 * second at most) and a first state of charge (three). */
static esp_err_t cw2017_restart(void)
{
    static const uint8_t steps[] = {0xF0, 0x30, 0x00};
    for (size_t i = 0; i < sizeof(steps); i++) {
        esp_err_t err = cw2017_put(FOS_CW2017_REG_MODE, steps[i]);
        if (err != ESP_OK) return err;
        vTaskDelay(pdMS_TO_TICKS(20));
    }
    uint8_t value = 0;
    int tries = 0;
    while (!(cw2017_get(FOS_CW2017_REG_VERSION, &value) == ESP_OK && fos_gauge_cw2017_running(value))) {
        if (++tries >= 50) return ESP_ERR_TIMEOUT;
        vTaskDelay(pdMS_TO_TICKS(20));
    }
    for (tries = 0; tries < 30; tries++) {
        if (cw2017_get(FOS_CW2017_REG_SOC, &value) == ESP_OK && value <= 100) return ESP_OK;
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

static esp_err_t cw2017_ensure(void)
{
    if (s_cw2017_ready) return ESP_OK;
    int64_t now = esp_timer_get_time();
    if (s_cw2017_tried_us && now - s_cw2017_tried_us < 1000000) return ESP_ERR_INVALID_STATE;
    s_cw2017_tried_us = now;
    const uint8_t *profile = cw2017_profile();
    uint8_t mode = 0, version = 0, alert = 0, stored = 0;
    esp_err_t err = cw2017_get(FOS_CW2017_REG_MODE, &mode);
    if (err == ESP_OK) err = cw2017_get(FOS_CW2017_REG_VERSION, &version);
    if (err == ESP_OK) err = cw2017_get(FOS_CW2017_REG_SOC_ALERT, &alert);
    bool loaded = err == ESP_OK && (alert & FOS_CW2017_UPDATE_FLAG);
    for (int i = 0; err == ESP_OK && loaded && i < FOS_CW2017_BATINFO_LEN; i++) {
        err = cw2017_get((uint8_t)(FOS_CW2017_REG_BATINFO + i), &stored);
        loaded = stored == profile[i];
    }
    if (err != ESP_OK) return err;
    bool restart = mode != 0x00 || !fos_gauge_cw2017_running(version);
    if (!loaded) {
        ESP_LOGI("fos_gauge", "cw2017: loading the cell's profile");
        for (int i = 0; err == ESP_OK && i < FOS_CW2017_BATINFO_LEN; i++) {
            err = cw2017_put((uint8_t)(FOS_CW2017_REG_BATINFO + i), profile[i]);
        }
        if (err == ESP_OK) err = cw2017_put(FOS_CW2017_REG_SOC_ALERT, FOS_CW2017_UPDATE_FLAG);
        if (err != ESP_OK) return err;
        vTaskDelay(pdMS_TO_TICKS(20));
        restart = true;
    }
    uint8_t soc = 0;
    if (!restart && (cw2017_get(FOS_CW2017_REG_SOC, &soc) != ESP_OK || soc > 100)) restart = true;
    if (restart) err = cw2017_restart();
    s_cw2017_ready = err == ESP_OK;
    return err;
}

/* The charger's status pin, high while it charges: the only way this board
 * says an input is in. An input without a pull, configured once. */
static bool cw2017_charging(void)
{
    static int8_t s_pin = -2;
    if (s_pin == -2) {
        s_pin = (int8_t)fos_board_charge_status_pin(fos_config()->hardware_preset);
        if (s_pin >= 0) {
            gpio_set_direction((gpio_num_t)s_pin, GPIO_MODE_INPUT);
            gpio_set_pull_mode((gpio_num_t)s_pin, GPIO_FLOATING);
        }
    }
    return s_pin >= 0 && gpio_get_level((gpio_num_t)s_pin) == 1;
}

static esp_err_t cw2017_read(fos_gauge_status_t *out)
{
    esp_err_t err = cw2017_ensure();
    uint8_t mode = 0, version = 0, vcell[2] = {0}, soc = 0;
    if (err == ESP_OK) err = cw2017_get(FOS_CW2017_REG_MODE, &mode);
    if (err == ESP_OK) err = cw2017_get(FOS_CW2017_REG_VERSION, &version);
    if (err == ESP_OK) err = cw2017_get(FOS_CW2017_REG_VCELL_H, &vcell[0]);
    if (err == ESP_OK) err = cw2017_get(FOS_CW2017_REG_VCELL_H + 1, &vcell[1]);
    if (err == ESP_OK) err = cw2017_get(FOS_CW2017_REG_SOC, &soc);
    if (err != ESP_OK) return err;
    if (mode != 0x00 || !fos_gauge_cw2017_running(version) || soc > 100) {
        /* Asleep or restarted under us: the next read brings it back. */
        s_cw2017_ready = false;
        return ESP_ERR_INVALID_STATE;
    }
    fos_gauge_decode_cw2017(vcell[0], vcell[1], soc, cw2017_charging(), out);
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
    return ESP_OK;
}
#endif /* ESP_PLATFORM */
