#include "fos_sound.h"

#include <stdio.h>
#include <string.h>

#include "cJSON.h"

#include "fos_buzzer.h"
#include "fos_cloud.h"
#include "fos_codec.h"
#include "fos_config.h"
#include "fos_volume.h"
#include "frameos_nim.h"

bool fos_sound_present(void)
{
    return fos_config()->buzzer_pin >= 0 || fos_codec_has_speaker();
}

/* A number member held to 0..100, `fallback` when it is not one. */
static int percent_of(const cJSON *root, const char *key, int fallback)
{
    const cJSON *item = cJSON_GetObjectItem(root, key);
    if (!cJSON_IsNumber(item)) return fallback;
    if (item->valuedouble <= 0) return 0;
    if (item->valuedouble >= 100) return 100;
    return (int)item->valuedouble;
}

bool fos_sound_command(const char *origin, const char *command, const char *payload_json)
{
    fos_volume_command_t which = fos_volume_command_of(command);
    if (which == FOS_VOLUME_CMD_NONE) return false;
    int step = 0, volume = -1, muted = -1;
    cJSON *root = payload_json ? cJSON_Parse(payload_json) : NULL;
    if (cJSON_IsObject(root)) {
        step = percent_of(root, "step", 0);
        volume = percent_of(root, "volume", -1);
        const cJSON *item = cJSON_GetObjectItem(root, "muted");
        if (cJSON_IsBool(item)) muted = cJSON_IsTrue(item) ? 1 : 0;
    }
    cJSON_Delete(root);
    fos_config_t *config = fos_config();
    fos_volume_t level = {config->volume, config->muted};
    if (fos_volume_command(&level, which, step, volume, muted)) {
        config->volume = level.volume;
        config->muted = level.muted;
        fos_sound_level_changed(origin);
    } else {
        /* At the top already, or muted again: the signal still says where
         * it is. */
        fos_sound_tick();
    }
    return true;
}

void fos_sound_tick(void)
{
    if (fos_config()->muted) return;
    fos_buzzer_click_down();
}

void fos_sound_level_changed(const char *origin)
{
    const fos_config_t *config = fos_config();
    esp_err_t err = fos_config_save();
    /* printf: INFO and WARN-only builds alike show it on the console. */
    if (err != ESP_OK) printf("sound: volume not saved (0x%x)\n", (unsigned)err);
    char line[128];
    snprintf(line, sizeof(line), "{\"event\":\"sound:volume\",\"volume\":%u,\"muted\":%s,\"origin\":\"%s\"}",
             (unsigned)config->volume, config->muted ? "true" : "false", origin ? origin : "system");
    frameos_nim_log_hook(line);
    fos_cloud_request_state();
    fos_sound_tick();
}

void fos_sound_input_changed(const char *origin)
{
    const fos_config_t *config = fos_config();
    esp_err_t err = fos_config_save();
    if (err != ESP_OK) printf("sound: microphone not saved (0x%x)\n", (unsigned)err);
    char line[128];
    snprintf(line, sizeof(line), "{\"event\":\"sound:input\",\"microphoneOff\":%s,\"inputGain\":%d,\"origin\":\"%s\"}",
             config->microphone_off ? "true" : "false", (int)config->input_gain, origin ? origin : "system");
    frameos_nim_log_hook(line);
    fos_cloud_request_state();
}

int fos_sound_outputs_json(char *buf, size_t len)
{
    /* Both where a board has both: they sound together (fos_buzzer.c). The
     * id is the kind, and the name the kind with a capital. */
    static const char *const kinds[2] = {"buzzer", "speaker"};
    const bool has[2] = {fos_config()->buzzer_pin >= 0, fos_codec_has_speaker()};
    size_t used = 0;
    if (len < 3) return -1;
    buf[used++] = '[';
    for (int i = 0; i < 2; i++) {
        if (!has[i]) continue;
        /* The speaker plays media too (fos_audio_player.c), and a buzzer
         * that is good enough; any other only its notes. */
        int n = snprintf(buf + used, len - used,
                         "%s{\"id\":\"%s\",\"kind\":\"%s\",\"name\":\"%c%s\",\"present\":true,\"media\":%s,"
                         "\"feedback\":true}",
                         used > 1 ? "," : "", kinds[i], kinds[i], kinds[i][0] - 'a' + 'A', kinds[i] + 1,
                         i == 1 || fos_buzzer_plays() ? "true" : "false");
        if (n < 0 || (size_t)n >= len - used) return -1;
        used += (size_t)n;
    }
    if (used + 2 > len) return -1;
    buf[used++] = ']';
    buf[used] = '\0';
    return (int)used;
}

static bool has_pdm(const fos_config_t *config)
{
    return config->mic_pins.clk >= 0 && config->mic_pins.data >= 0;
}

const char *fos_sound_record_input(void)
{
    const fos_config_t *config = fos_config();
    if (config->microphone_off) return "";
    /* fos_mic.c's rule: a PDM microphone's pins first, else the codec's ADC. */
    if (has_pdm(config)) return "pdm";
    if (fos_codec_has_mic()) return "codec";
    return "";
}

void fos_sound_facts(fos_sound_facts_t *out)
{
    const fos_config_t *config = fos_config();
    memset(out, 0, sizeof(*out));
    out->volume = config->volume;
    out->muted = config->muted;
    out->microphone_off = config->microphone_off;
    /* Both sound a note where a board has both; the speaker is named. */
    const char *feedback = fos_codec_has_speaker() ? "speaker" : config->buzzer_pin >= 0 ? "buzzer" : "";
    snprintf(out->feedback, sizeof(out->feedback), "%s", feedback);
    snprintf(out->media, sizeof(out->media), "%s", fos_codec_has_speaker() ? "speaker" : fos_buzzer_plays() ? "buzzer" : "");
    snprintf(out->record, sizeof(out->record), "%s", fos_sound_record_input());
}

int fos_sound_inputs_json(char *buf, size_t len)
{
    /* One microphone a board, the one fos_mic.c opens: its id is its kind
     * (fos_sound_rules.h `fos_input_kind_t`'s names). */
    const fos_config_t *config = fos_config();
    const char *kind = has_pdm(config) ? "pdm" : fos_codec_has_mic() ? "codec" : NULL;
    int n = kind ? snprintf(buf, len, "[{\"id\":\"%s\",\"kind\":\"%s\",\"name\":\"Microphone\",\"present\":true}]",
                            kind, kind)
                 : snprintf(buf, len, "[]");
    return n < 0 || (size_t)n >= len ? -1 : n;
}
