/* Outputs, the route, a tone's wave: fos_sound_rules.h says what each one is. */
#include "fos_sound_rules.h"

#include <string.h>

static const char *const k_kind_names[FOS_OUT_KINDS] = {
    "buzzer", "speaker", "hdmi", "headphones", "i2s", "usb", "bluetooth", "android", "browser",
};

const char *fos_output_kind_name(int kind)
{
    return kind >= 0 && kind < FOS_OUT_KINDS ? k_kind_names[kind] : "";
}

static void copy_text(char *dst, size_t cap, const char *src, size_t len)
{
    if (cap == 0) return;
    if (len >= cap) len = cap - 1;
    memcpy(dst, src, len);
    dst[len] = '\0';
}

static bool starts_with(const char *text, const char *prefix)
{
    return strncmp(text, prefix, strlen(prefix)) == 0;
}

static void hdmi_output(fos_sound_output_t *out, int port)
{
    out->kind = FOS_OUT_HDMI;
    out->hdmi_port = port;
    out->present = false;
    copy_text(out->name, sizeof(out->name), "HDMI 1", 6);
    out->name[5] = (char)('0' + port);
}

static void name_output(fos_sound_output_t *out, const char *card_id, const char *driver, const char *long_name,
                        size_t long_len)
{
    if (starts_with(card_id, "vc4hdmi") || starts_with(driver, "vc4-hdmi")) {
        /* KMS's: vc4hdmi0 and vc4hdmi1 on a Pi 4 and 5, vc4hdmi alone on one port. */
        char digit = starts_with(card_id, "vc4hdmi") ? card_id[7] : '\0';
        hdmi_output(out, digit >= '0' && digit <= '8' ? digit - '0' + 1 : 1);
        return;
    }
    if (starts_with(driver, "bcm2835_hdmi")) {
        /* The firmware's own HDMI sound (no KMS): "b1", "b2", named "bcm2835 HDMI 1". */
        size_t len = strlen(card_id);
        int port = len > 0 && card_id[len - 1] >= '1' && card_id[len - 1] <= '9' ? card_id[len - 1] - '0' : 1;
        hdmi_output(out, port);
        return;
    }
    out->present = true;
    if (strcmp(card_id, "Headphones") == 0 || starts_with(driver, "bcm2835_headpho")) {
        out->kind = FOS_OUT_HEADPHONES;
        copy_text(out->name, sizeof(out->name), "Headphone jack", 14);
        return;
    }
    out->kind = strstr(driver, "USB-Audio") != NULL ? FOS_OUT_USB : FOS_OUT_I2S;
    if (long_len > 0) {
        copy_text(out->name, sizeof(out->name), long_name, long_len);
    } else {
        copy_text(out->name, sizeof(out->name), card_id, strlen(card_id));
    }
}

/* One line of /proc/asound/cards that starts a card:
 *  " 0 [vc4hdmi0       ]: vc4-hdmi - vc4-hdmi-0"
 * The next line is its long name, which this reader does not need. */
static bool parse_card_line(const char *line, size_t len, fos_sound_output_t *out)
{
    size_t i = 0;
    while (i < len && line[i] == ' ') i++;
    if (i == len || line[i] < '0' || line[i] > '9') return false;
    while (i < len && line[i] >= '0' && line[i] <= '9') i++;
    while (i < len && line[i] == ' ') i++;
    if (i == len || line[i] != '[') return false;
    size_t id_start = ++i;
    while (i < len && line[i] != ']') i++;
    if (i == len) return false;
    size_t id_end = i;
    while (id_end > id_start && line[id_end - 1] == ' ') id_end--;
    if (id_end == id_start) return false;
    char card_id[FOS_SOUND_ID_MAX - 5];
    copy_text(card_id, sizeof(card_id), line + id_start, id_end - id_start);
    i++;
    if (i < len && line[i] == ':') i++;
    while (i < len && line[i] == ' ') i++;
    /* "<driver> - <short name>" */
    size_t driver_start = i;
    const char *dash = NULL;
    for (size_t j = i; j + 2 < len; j++) {
        if (line[j] == ' ' && line[j + 1] == '-' && line[j + 2] == ' ') {
            dash = line + j;
            break;
        }
    }
    size_t driver_end = dash ? (size_t)(dash - line) : len;
    char driver[32];
    copy_text(driver, sizeof(driver), line + driver_start, driver_end - driver_start);
    const char *short_name = dash ? dash + 3 : "";
    size_t short_len = dash ? len - (size_t)(short_name - line) : 0;
    while (short_len > 0 && (short_name[short_len - 1] == ' ' || short_name[short_len - 1] == '\r')) short_len--;
    memset(out, 0, sizeof(*out));
    memcpy(out->id, "alsa:", 5);
    copy_text(out->id + 5, sizeof(out->id) - 5, card_id, strlen(card_id));
    name_output(out, card_id, driver, short_name, short_len);
    return true;
}

int fos_sound_parse_cards(const char *text, fos_sound_output_t *out, int max)
{
    int n = 0;
    if (text == NULL || out == NULL) return 0;
    const char *line = text;
    while (*line != '\0' && n < max) {
        const char *end = strchr(line, '\n');
        size_t len = end ? (size_t)(end - line) : strlen(line);
        if (parse_card_line(line, len, &out[n])) n++;
        if (end == NULL) break;
        line = end + 1;
    }
    return n;
}

bool fos_sound_drm_connected(const char *status_text)
{
    return status_text != NULL && starts_with(status_text, "connected");
}

void fos_sound_set_hdmi(fos_sound_output_t *output, int connected)
{
    output->present = connected != 0;
    output->unsure = connected < 0;
}

void fos_sound_missing_output(const char *id, fos_sound_output_t *out)
{
    memset(out, 0, sizeof(*out));
    if (id == NULL) id = "";
    copy_text(out->id, sizeof(out->id), id, strlen(id));
    const char *card = starts_with(id, "alsa:") ? id + 5 : id;
    if (starts_with(card, "vc4hdmi")) {
        hdmi_output(out, card[7] >= '0' && card[7] <= '8' ? card[7] - '0' + 1 : 1);
    } else if ((card[0] == 'b') && card[1] >= '1' && card[1] <= '9' && card[2] == '\0') {
        hdmi_output(out, card[1] - '0');
    } else if (strcmp(card, "Headphones") == 0) {
        out->kind = FOS_OUT_HEADPHONES;
        copy_text(out->name, sizeof(out->name), "Headphone jack", 14);
    } else if (starts_with(id, "bt:")) {
        out->kind = FOS_OUT_BLUETOOTH;
        copy_text(out->name, sizeof(out->name), card + 3, strlen(card + 3));
    } else if (strcmp(id, "buzzer") == 0) {
        out->kind = FOS_OUT_BUZZER;
        copy_text(out->name, sizeof(out->name), "Buzzer", 6);
    } else if (strcmp(id, "speaker") == 0) {
        out->kind = FOS_OUT_SPEAKER;
        copy_text(out->name, sizeof(out->name), "Speaker", 7);
    } else {
        /* What comes and goes is most likely a USB card. */
        out->kind = FOS_OUT_USB;
        copy_text(out->name, sizeof(out->name), card, strlen(card));
    }
    out->present = false;
}

static int find_present(const fos_sound_output_t *outputs, int n, const char *id)
{
    if (id == NULL || id[0] == '\0') return -1;
    for (int i = 0; i < n; i++) {
        if (outputs[i].present && strcmp(outputs[i].id, id) == 0) return i;
    }
    return -1;
}

/* The first present output of `kind`; for HDMI, `unsure` says which: those
 * a connector says have a monitor, or those that cannot tell. */
static int first_of(const fos_sound_output_t *outputs, int n, int kind, bool unsure)
{
    for (int i = 0; i < n; i++) {
        if (outputs[i].present && outputs[i].kind == kind && outputs[i].unsure == unsure) return i;
    }
    return -1;
}

static int first_of_kind(const fos_sound_output_t *outputs, int n, int kind)
{
    return first_of(outputs, n, kind, false);
}

/* HDMI that cannot tell whether a monitor is there comes after the jack: a
 * Buildroot Pi with a speaker on its jack and nothing on HDMI. */
#define FOS_OUT_HDMI_UNSURE 0x80
static const uint8_t k_media_order[] = {
    FOS_OUT_BLUETOOTH, FOS_OUT_SPEAKER, FOS_OUT_USB, FOS_OUT_I2S, FOS_OUT_HDMI,
    FOS_OUT_HEADPHONES, FOS_OUT_HDMI | FOS_OUT_HDMI_UNSURE, FOS_OUT_ANDROID, FOS_OUT_BROWSER,
};

static int first_in_order(const fos_sound_output_t *outputs, int n, uint8_t entry)
{
    return first_of(outputs, n, entry & ~FOS_OUT_HDMI_UNSURE, (entry & FOS_OUT_HDMI_UNSURE) != 0);
}

int fos_sound_route(const fos_sound_output_t *outputs, int n, fos_sound_kind_t kind,
                    const char *chosen, const char *media_chosen)
{
    if (outputs == NULL || n <= 0) return -1;
    int at = find_present(outputs, n, chosen);
    if (at >= 0) return at;
    if (kind == FOS_SOUND_FEEDBACK) {
        at = first_of_kind(outputs, n, FOS_OUT_BUZZER);
        if (at >= 0) return at;
        at = first_of_kind(outputs, n, FOS_OUT_SPEAKER);
        if (at >= 0) return at;
        /* Never a Bluetooth speaker of itself: a tap's click there comes a
         * fifth of a second late. */
        at = fos_sound_route(outputs, n, FOS_SOUND_MEDIA, media_chosen, NULL);
        if (at >= 0 && outputs[at].kind == FOS_OUT_BLUETOOTH) {
            for (size_t k = 1; k < sizeof(k_media_order); k++) {
                int other = first_in_order(outputs, n, k_media_order[k]);
                if (other >= 0) return other;
            }
            return -1;
        }
        return at;
    }
    for (size_t k = 0; k < sizeof(k_media_order); k++) {
        at = first_in_order(outputs, n, k_media_order[k]);
        if (at >= 0) return at;
    }
    return -1;
}

/* --------------------------------------------------------------- inputs */

static const char *const k_input_kind_names[FOS_IN_KINDS] = {
    "pdm", "codec", "usb", "i2s", "bluetooth", "android", "browser",
};

const char *fos_input_kind_name(int kind)
{
    return kind >= 0 && kind < FOS_IN_KINDS ? k_input_kind_names[kind] : "";
}

/* Whether /proc/asound/pcm says card `card` captures: a line
 * "01-00: USB Audio : USB Audio : playback 1 : capture 1". */
static bool card_has(const char *pcm_text, int card, const char *what)
{
    size_t what_len = strlen(what);
    if (pcm_text == NULL || card < 0 || card > 99) return false;
    const char *line = pcm_text;
    while (*line != '\0') {
        const char *end = strchr(line, '\n');
        size_t len = end ? (size_t)(end - line) : strlen(line);
        if (len > 3 && line[0] == (char)('0' + card / 10) && line[1] == (char)('0' + card % 10) && line[2] == '-') {
            for (size_t j = 0; j + what_len <= len; j++) {
                if (memcmp(line + j, what, what_len) == 0) return true;
            }
        }
        if (end == NULL) break;
        line = end + 1;
    }
    return false;
}

static int card_number(const char *line, size_t len)
{
    size_t i = 0;
    int card = -1;
    while (i < len && line[i] == ' ') i++;
    if (i < len && line[i] >= '0' && line[i] <= '9') {
        card = 0;
        while (i < len && line[i] >= '0' && line[i] <= '9') card = card * 10 + (line[i++] - '0');
    }
    return card;
}

int fos_sound_parse_outputs(const char *cards_text, const char *pcm_text, fos_sound_output_t *out, int max)
{
    if (pcm_text == NULL || pcm_text[0] == '\0') return fos_sound_parse_cards(cards_text, out, max);
    int n = 0;
    if (cards_text == NULL || out == NULL) return 0;
    const char *line = cards_text;
    while (*line != '\0' && n < max) {
        const char *end = strchr(line, '\n');
        size_t len = end ? (size_t)(end - line) : strlen(line);
        int card = card_number(line, len);
        /* A card that only captures (a USB microphone, a webcam) is no output. */
        if (card >= 0 && parse_card_line(line, len, &out[n]) &&
            (out[n].kind == FOS_OUT_HDMI || card_has(pcm_text, card, "playback 1")))
            n++;
        if (end == NULL) break;
        line = end + 1;
    }
    return n;
}

int fos_sound_parse_inputs(const char *cards_text, const char *pcm_text, fos_sound_input_t *out, int max)
{
    int n = 0;
    if (cards_text == NULL || out == NULL) return 0;
    const char *line = cards_text;
    while (*line != '\0' && n < max) {
        const char *end = strchr(line, '\n');
        size_t len = end ? (size_t)(end - line) : strlen(line);
        size_t i = 0;
        while (i < len && line[i] == ' ') i++;
        int card = -1;
        if (i < len && line[i] >= '0' && line[i] <= '9') {
            card = 0;
            while (i < len && line[i] >= '0' && line[i] <= '9') card = card * 10 + (line[i++] - '0');
        }
        fos_sound_output_t as_output;
        if (card >= 0 && parse_card_line(line, len, &as_output) && card_has(pcm_text, card, "capture 1")) {
            fos_sound_input_t *in = &out[n++];
            memset(in, 0, sizeof(*in));
            memcpy(in->id, as_output.id, sizeof(in->id));
            memcpy(in->name, as_output.name, sizeof(in->name));
            in->kind = as_output.kind == FOS_OUT_USB ? FOS_IN_USB : FOS_IN_I2S;
            in->present = true;
        }
        if (end == NULL) break;
        line = end + 1;
    }
    return n;
}

/* What a person added beats what the board came with. */
static const uint8_t k_input_order[] = {
    FOS_IN_USB, FOS_IN_I2S, FOS_IN_CODEC, FOS_IN_PDM, FOS_IN_BLUETOOTH, FOS_IN_ANDROID, FOS_IN_BROWSER,
};

int fos_input_route(const fos_sound_input_t *inputs, int n, fos_input_use_t use, const char *chosen,
                    bool microphone_off)
{
    (void)use;
    if (microphone_off || inputs == NULL || n <= 0) return -1;
    if (chosen != NULL && chosen[0] != '\0') {
        for (int i = 0; i < n; i++) {
            if (inputs[i].present && strcmp(inputs[i].id, chosen) == 0) return i;
        }
    }
    for (size_t k = 0; k < sizeof(k_input_order); k++) {
        for (int i = 0; i < n; i++) {
            if (inputs[i].present && inputs[i].kind == k_input_order[k]) return i;
        }
    }
    return -1;
}

/* ---------------------------------------------------------------- tones */

#define TONE_AMPLITUDE 8192 /* -12 dBFS at the frame's full volume */
#define TONE_EDGE_MS 4

void fos_tone_synth_init(fos_tone_synth_t *synth, const uint16_t *hz, const uint16_t *ms, int count,
                         uint32_t rate)
{
    memset(synth, 0, sizeof(*synth));
    synth->rate = rate > 0 ? rate : 48000;
    if (hz == NULL || ms == NULL || count <= 0) return;
    if (count > FOS_TONE_NOTES_MAX) count = FOS_TONE_NOTES_MAX;
    for (int i = 0; i < count; i++) {
        synth->hz[i] = hz[i];
        synth->ms[i] = ms[i];
    }
    synth->count = count;
}

uint32_t fos_tone_synth_run(fos_tone_synth_t *synth, int16_t *out, uint32_t frames)
{
    uint32_t made = 0;
    const uint32_t edge = synth->rate * TONE_EDGE_MS / 1000;
    while (made < frames && synth->note < synth->count) {
        const uint32_t length = (uint32_t)((uint64_t)synth->ms[synth->note] * synth->rate / 1000);
        const uint32_t hz = synth->hz[synth->note];
        const uint32_t step = hz > 0 ? (uint32_t)(((uint64_t)hz << 32) / synth->rate) : 0;
        while (made < frames && synth->at < length) {
            int32_t value = 0;
            if (hz > 0) {
                /* A triangle: up over the first half of the phase, down over the second. */
                uint32_t p = synth->phase_q32;
                int32_t tri = (int32_t)(p >> 16); /* 0 .. 65535 */
                int32_t v = tri < 32768 ? tri * 2 - 32768 : (65535 - tri) * 2 - 32768;
                uint32_t env = 256;
                if (edge > 0) {
                    uint32_t from_end = length - synth->at;
                    if (synth->at < edge) env = synth->at * 256 / edge;
                    if (from_end < edge && from_end * 256 / edge < env) env = from_end * 256 / edge;
                }
                value = (int32_t)((int64_t)v * TONE_AMPLITUDE / 32768 * (int32_t)env / 256);
                synth->phase_q32 += step;
            }
            out[made * 2] = (int16_t)value;
            out[made * 2 + 1] = (int16_t)value;
            made++;
            synth->at++;
        }
        if (synth->at >= length) {
            synth->note++;
            synth->at = 0;
            synth->phase_q32 = 0;
        }
    }
    return made;
}

/* ------------------------------------------------------------ the mix */

void fos_sound_mix_into(int32_t *acc, const int16_t *src, size_t samples, uint32_t gain_q16)
{
    if (gain_q16 == 0) return;
    for (size_t i = 0; i < samples; i++) {
        acc[i] += (int32_t)(((int64_t)src[i] * gain_q16) >> 16);
    }
}

void fos_sound_clip(const int32_t *acc, int16_t *out, size_t samples)
{
    for (size_t i = 0; i < samples; i++) {
        int32_t v = acc[i];
        out[i] = (int16_t)(v > 32767 ? 32767 : v < -32768 ? -32768 : v);
    }
}

/* ------------------------------------------------------ picture and sound */

void fos_av_init(fos_av_t *av)
{
    memset(av, 0, sizeof(*av));
    av->rate_q16 = 65536;
}

static double wrapped(double diff, double duration)
{
    if (duration <= 0) return diff;
    while (diff > duration / 2) diff -= duration;
    while (diff < -duration / 2) diff += duration;
    return diff;
}

fos_av_step_t fos_av_look(fos_av_t *av, double sound_at, double picture_at, double duration)
{
    fos_av_step_t step = {FOS_AV_KEEP, 0};
    const double diff = wrapped(sound_at - picture_at, duration);
    const double size = diff < 0 ? -diff : diff;
    if (size > FOS_AV_RESTART_S) {
        fos_av_init(av);
        step.action = FOS_AV_RESTART;
        return step;
    }
    if (size > FOS_AV_SHIFT_S) {
        if (++av->outside >= 2) {
            fos_av_init(av);
            step.action = FOS_AV_SHIFT;
            step.amount = diff;
        }
        return step;
    }
    av->outside = 0;
    /* A look is half a frame either way: an average of the last few. */
    av->smoothed = av->primed ? av->smoothed * 0.75 + diff * 0.25 : diff;
    av->primed = true;
    const double smoothed = av->smoothed < 0 ? -av->smoothed : av->smoothed;
    if (smoothed > FOS_AV_TRIM_S) {
        av->rate_q16 = av->smoothed > 0 ? 65536 - FOS_AV_TRIM_Q16 : 65536 + FOS_AV_TRIM_Q16;
    } else if (smoothed < FOS_AV_ALIGNED_S) {
        av->rate_q16 = 65536;
    }
    return step;
}

/* ----------------------------------------------------- ffmpeg's words */

double fos_sound_parse_duration(const char *line)
{
    if (line == NULL) return -2;
    const char *at = strstr(line, "Duration: ");
    if (at == NULL) return -2;
    at += 10;
    if (starts_with(at, "N/A")) return -1;
    int part[3] = {0, 0, 0};
    for (int k = 0; k < 3; k++) {
        int digits = 0;
        while (*at >= '0' && *at <= '9') {
            part[k] = part[k] * 10 + (*at - '0');
            at++;
            digits++;
        }
        if (digits == 0) return -2;
        if (k < 2) {
            if (*at != ':') return -2;
            at++;
        }
    }
    double seconds = part[0] * 3600.0 + part[1] * 60.0 + part[2];
    if (*at == '.') {
        at++;
        double scale = 0.1;
        while (*at >= '0' && *at <= '9') {
            seconds += (*at - '0') * scale;
            scale /= 10;
            at++;
        }
    }
    return seconds;
}
