/*
 * Host tests for the ESP32's volume and mute (main/fos_sound.c,
 * docs/audio.md): the four commands' payloads read and kept, what a change
 * says (the `sound:volume` line, a state report, a save), the signal that
 * follows, and the board's outputs as the planes read them. The rule of each
 * command is fos_volume.c's (test_fos_volume.c); the firmware around it is
 * the stubs below, which only take notes.
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain -Imain/tests/host_shim \
 *      -Icomponents/frameos_nim/include -I../../frameos/src/frameos/audio \
 *      -I$IDF_PATH/components/json/cJSON $IDF_PATH/components/json/cJSON/cJSON.c \
 *      ../../frameos/src/frameos/audio/fos_volume.c main/fos_sound.c \
 *      main/tests/test_fos_sound.c -lm -o t && ./t
 *
 * (from embedded/esp32/; backend/app/tasks/tests/test_esp32_sound.py runs it.)
 */
#include <stdio.h>
#include <string.h>

#include "fos_buzzer.h"
#include "fos_cloud.h"
#include "fos_codec.h"
#include "fos_config.h"
#include "fos_sound.h"
#include "frameos_nim.h"

/* ------------------------------------------------------------------ notes */

static fos_config_t s_config;
static struct {
    int saves;
    int reports;
    int ticks;
    int logs;
    char log[256];
    bool speaker;
    bool buzzer_plays;
    bool codec_mic;
    esp_err_t save_result;
} n;

static void reset(int volume, bool muted)
{
    memset(&n, 0, sizeof(n));
    memset(&s_config, 0, sizeof(s_config));
    s_config.volume = (uint8_t)volume;
    s_config.muted = muted;
    s_config.buzzer_pin = 45;
    s_config.mic_pins.clk = -1;
    s_config.mic_pins.data = -1;
    s_config.mic_pins.pwr = -1;
}

fos_config_t *fos_config(void) { return &s_config; }
esp_err_t fos_config_save(void)
{
    n.saves++;
    return n.save_result;
}
bool fos_codec_has_speaker(void) { return n.speaker; }
bool fos_buzzer_plays(void) { return n.buzzer_plays; }
bool fos_codec_has_mic(void) { return n.codec_mic; }
void fos_cloud_request_state(void) { n.reports++; }
void fos_buzzer_click_down(void) { n.ticks++; }
void frameos_nim_log_hook(const char *msg)
{
    n.logs++;
    snprintf(n.log, sizeof(n.log), "%s", msg);
}

/* ------------------------------------------------------------------ checks */

static int checks = 0;
static int failures = 0;

#define CHECK(cond)                                                \
    do {                                                           \
        checks++;                                                  \
        if (!(cond)) {                                             \
            failures++;                                            \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        }                                                          \
    } while (0)

static void test_up_and_down(void)
{
    reset(50, true);
    CHECK(fos_sound_command("eventMap", "volumeUp", "{}"));
    CHECK(s_config.volume == 60 && !s_config.muted);
    CHECK(n.saves == 1 && n.reports == 1 && n.ticks == 1);
    CHECK(strcmp(n.log, "{\"event\":\"sound:volume\",\"volume\":60,\"muted\":false,\"origin\":\"eventMap\"}") == 0);

    reset(50, false);
    CHECK(fos_sound_command("http:write", "volumeDown", "{\"step\":25}"));
    CHECK(s_config.volume == 25);
    CHECK(strstr(n.log, "\"origin\":\"http:write\"") != NULL);

    /* A step that is no number is the default; one past 100 is 100. */
    reset(50, false);
    CHECK(fos_sound_command("system", "volumeDown", "{\"step\":\"lots\"}"));
    CHECK(s_config.volume == 40);
    reset(50, false);
    CHECK(fos_sound_command("system", "volumeUp", "{\"step\":1e30}"));
    CHECK(s_config.volume == 100);

    /* At the top already: nothing kept or said, but the signal still says
     * how loud it is. */
    reset(100, false);
    CHECK(fos_sound_command("eventMap", "volumeUp", NULL));
    CHECK(n.saves == 0 && n.reports == 0 && n.logs == 0 && n.ticks == 1);
}

static void test_set_and_mute(void)
{
    reset(50, false);
    CHECK(fos_sound_command("schedule", "setVolume", "{\"muted\":true}"));
    CHECK(s_config.muted && s_config.volume == 50);
    /* Muted: no signal. */
    CHECK(n.saves == 1 && n.ticks == 0);
    CHECK(strcmp(n.log, "{\"event\":\"sound:volume\",\"volume\":50,\"muted\":true,\"origin\":\"schedule\"}") == 0);

    reset(50, true);
    CHECK(fos_sound_command("schedule", "setVolume", "{\"volume\":30,\"muted\":false}"));
    CHECK(!s_config.muted && s_config.volume == 30 && n.ticks == 1);

    reset(50, false);
    CHECK(fos_sound_command("http:admin", "setVolume", "{\"volume\":-4}"));
    CHECK(s_config.volume == 0);
    reset(50, false);
    CHECK(fos_sound_command("http:admin", "setVolume", "not json"));
    CHECK(s_config.volume == 50 && n.saves == 0);

    reset(70, false);
    CHECK(fos_sound_command("panel", "toggleMute", NULL));
    CHECK(s_config.muted && s_config.volume == 70 && n.ticks == 0);
    CHECK(fos_sound_command("panel", "toggleMute", NULL));
    CHECK(!s_config.muted && n.ticks == 1 && n.saves == 2);
}

static void test_not_a_volume_command(void)
{
    reset(50, false);
    CHECK(!fos_sound_command("system", "toggleLight", "{}"));
    CHECK(n.saves == 0 && n.logs == 0 && n.ticks == 0);
}

static void test_outputs(void)
{
    char buf[256];
    reset(100, false);
    CHECK(fos_sound_present());
    CHECK(fos_sound_outputs_json(buf, sizeof(buf)) > 0);
    CHECK(strcmp(buf, "[{\"id\":\"buzzer\",\"kind\":\"buzzer\",\"name\":\"Buzzer\",\"present\":true,"
                      "\"media\":false,\"feedback\":true}]") == 0);

    reset(100, false);
    s_config.buzzer_pin = -1;
    n.speaker = true;
    CHECK(fos_sound_present());
    CHECK(fos_sound_outputs_json(buf, sizeof(buf)) > 0);
    CHECK(strcmp(buf, "[{\"id\":\"speaker\",\"kind\":\"speaker\",\"name\":\"Speaker\",\"present\":true,"
                      "\"media\":true,\"feedback\":true}]") == 0);

    s_config.buzzer_pin = 45;
    CHECK(fos_sound_outputs_json(buf, sizeof(buf)) > 0);
    CHECK(strstr(buf, "\"id\":\"buzzer\"") != NULL && strstr(buf, "},{\"id\":\"speaker\"") != NULL);
    /* A buffer too small says so. */
    CHECK(fos_sound_outputs_json(buf, 40) == -1);

    /* A buzzer good enough for sounds (the Sticky's) is where media goes. */
    reset(100, false);
    n.buzzer_plays = true;
    CHECK(fos_sound_outputs_json(buf, sizeof(buf)) > 0 && strstr(buf, "\"media\":true") != NULL);

    /* An LED that follows the notes is no output: nothing heard. */
    reset(100, false);
    s_config.buzzer_pin = -1;
    CHECK(!fos_sound_present());
    CHECK(fos_sound_outputs_json(buf, sizeof(buf)) == 2 && strcmp(buf, "[]") == 0);
}

static void test_facts_and_inputs(void)
{
    char buf[128];
    fos_sound_facts_t facts;
    /* A buzzer alone: its notes, no media, no microphone. */
    reset(40, true);
    fos_sound_facts(&facts);
    CHECK(facts.volume == 40 && facts.muted == 1 && facts.microphone_off == 0);
    CHECK(strcmp(facts.feedback, "buzzer") == 0 && strcmp(facts.media, "") == 0 && strcmp(facts.record, "") == 0);
    CHECK(fos_sound_inputs_json(buf, sizeof(buf)) == 2 && strcmp(buf, "[]") == 0);
    /* One that plays sounds too. */
    n.buzzer_plays = true;
    fos_sound_facts(&facts);
    CHECK(strcmp(facts.feedback, "buzzer") == 0 && strcmp(facts.media, "buzzer") == 0);
    /* A codec: its speaker plays both, its ADC hears. */
    reset(70, false);
    n.speaker = true;
    n.codec_mic = true;
    fos_sound_facts(&facts);
    CHECK(strcmp(facts.feedback, "speaker") == 0 && strcmp(facts.media, "speaker") == 0);
    CHECK(strcmp(facts.record, "codec") == 0);
    CHECK(fos_sound_inputs_json(buf, sizeof(buf)) > 0);
    CHECK(strcmp(buf, "[{\"id\":\"codec\",\"kind\":\"codec\",\"name\":\"Microphone\",\"present\":true}]") == 0);
    /* A PDM microphone's pins come first; off, nothing hears. */
    s_config.mic_pins.clk = 42;
    s_config.mic_pins.data = 41;
    CHECK(strcmp(fos_sound_record_input(), "pdm") == 0);
    CHECK(fos_sound_inputs_json(buf, sizeof(buf)) > 0 && strstr(buf, "\"kind\":\"pdm\"") != NULL);
    s_config.microphone_off = true;
    fos_sound_facts(&facts);
    CHECK(facts.microphone_off == 1 && strcmp(facts.record, "") == 0);
    /* The input is still listed: it is there, only off. */
    CHECK(fos_sound_inputs_json(buf, sizeof(buf)) > 0 && strstr(buf, "\"present\":true") != NULL);
    CHECK(fos_sound_inputs_json(buf, 20) == -1);
}

int main(void)
{
    test_up_and_down();
    test_set_and_mute();
    test_not_a_volume_command();
    test_outputs();
    test_facts_and_inputs();
    printf("%d checks, %d failures\n", checks, failures);
    return failures == 0 ? 0 : 1;
}
