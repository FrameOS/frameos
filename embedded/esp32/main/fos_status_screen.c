#include "fos_status_screen.h"
#include "fos_client.h"
#include "fos_framebuffer.h"
#include "fos_logo_bitmap.h"
#include "fos_panel_draw.h"
#include "fos_rotation.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "esp_heap_caps.h"
#include "esp_log.h"

#include "frameos_display.h"

static const char *TAG = "fos_status";

/* The FrameOS mark, `scale` panel pixels per bitmap pixel. */
static void draw_mark(const fos_panel_surface_t *s, int x, int y, int scale)
{
    for (int row = 0; row < FOS_LOGO_H; row++) {
        uint32_t bits = FOS_LOGO_ROWS[row];
        for (int col = 0; col < FOS_LOGO_W; col++) {
            if (bits & (1u << (FOS_LOGO_W - 1 - col))) {
                fos_panel_fill_rect(s, x + col * scale, y + row * scale, scale, scale, true);
            }
        }
    }
}

/* The header every FrameOS status screen shares (frameos/utils/status_screen.nim
 * draws the same thing with pixie): the mark, "FrameOS" beside it, and one
 * status line under the wordmark. Returns the y just below the header. */
static int draw_header(const fos_panel_surface_t *s, int x, int y, int scale, const char *status)
{
    int title_scale = scale + 1;
    int title_h = 7 * title_scale;
    int status_h = 7 * scale;
    int text_h = title_h + scale * 2 + status_h;
    int mark_scale = text_h >= FOS_LOGO_H * 2 ? 2 : 1;
    int mark_h = FOS_LOGO_H * mark_scale;
    int header_h = mark_h > text_h ? mark_h : text_h;

    draw_mark(s, x, y + (header_h - mark_h) / 2, mark_scale);
    int text_x = x + FOS_LOGO_W * mark_scale + scale * 4;
    int text_y = y + (header_h - text_h) / 2;
    fos_panel_draw_text(s, "FrameOS", text_x, text_y, title_scale);
    fos_panel_draw_text(s, status, text_x, text_y + title_h + scale * 2,
                        fos_panel_fit_scale(status, scale, s->width - text_x - x));
    return y + header_h;
}

/* The header and the lines under it, black on white over the whole panel,
 * in the 5x7 font: what the frame shows when the runtime cannot draw its
 * status screen (system/apps/statusScreen). `big` has a bit for each line
 * set a size larger. `moving`: /state's move, drawn the way up the frame's
 * pictures are and on black on an LCD, as its boot mark is, because the flash
 * writes under it tear an RGB one's picture (lcd_st7701s_rgb.c). The others
 * predate the rotation setting: panel orientation. */
static esp_err_t show_lines(const char *status, const char *const *lines, int count, unsigned big, bool moving)
{
    if (!fos_display_present()) return ESP_ERR_INVALID_STATE;

    int width = fos_display_width();
    int height = fos_display_height();
    fos_pixel_format_t format = fos_display_format();
    size_t len = fos_display_buffer_size();
    uint8_t *buf = fos_framebuffer_acquire(len);
    if (!buf) {
        ESP_LOGE(TAG, "out of memory for %u byte status screen", (unsigned)len);
        return ESP_ERR_NO_MEM;
    }
    memset(buf, fos_panel_white_fill(format), len);
    const fos_panel_surface_t surface = {
        .buf = buf, .width = width, .height = height, .format = format, .rotate = moving ? fos_rotation() : 0,
    };
    width = fos_panel_scene_width(&surface);
    height = fos_panel_scene_height(&surface);

    int scale = width >= 700 && height >= 400 ? 4 : width >= 400 ? 3 : 2;
    int margin = width / 16 < 12 ? 12 : width / 16;
    if (fos_display_round()) margin = width * 3 / 20; /* the square inside the circle */
    int gap = scale * 4;
    int avail = width - 2 * margin;
    int y = draw_header(&surface, margin, margin, scale, status) + gap * 2;
    for (int i = 0; i < count; i++) {
        int line_scale = fos_panel_fit_scale(lines[i], scale + ((big >> i) & 1), avail);
        fos_panel_draw_text(&surface, lines[i], margin, y, line_scale);
        y += 7 * line_scale + gap;
    }

    if (moving && fos_display_is_lcd()) {
        for (size_t i = 0; i < len; i++) buf[i] ^= 0xFF;
    }
    esp_err_t err = fos_display_blit(buf, len);
    fos_framebuffer_release(buf);
    /* The panel no longer shows the last render: the next one refreshes. */
    fos_client_note_panel_drawn();
    if (err != ESP_OK) ESP_LOGW(TAG, "status screen failed: %s", esp_err_to_name(err));
    return err;
}

esp_err_t fos_status_screen_show_portal(const char *ssid, const char *psk, const char *ip)
{
    char ssid_line[48];
    char psk_line[80];
    char ip_line[64];
    snprintf(ssid_line, sizeof(ssid_line), "Wi-Fi: %s", ssid && ssid[0] ? ssid : "FrameOS");
    snprintf(psk_line, sizeof(psk_line), "Password: %s", psk && psk[0] ? psk : "(none)");
    snprintf(ip_line, sizeof(ip_line), "then open http://%s/", ip && ip[0] ? ip : "192.168.4.1");
    const char *const lines[] = {"Join this network from your phone or laptop", ssid_line, psk_line, ip_line};
    esp_err_t err = show_lines("Setup: not on a network yet", lines, 4, 0x6, false);
    if (err == ESP_OK) {
        ESP_LOGI(TAG, "portal status screen rendered: ssid=%s ip=%s",
                 ssid_line, ip && ip[0] ? ip : "192.168.4.1");
    }
    return err;
}

esp_err_t fos_status_screen_show_status(const char *name, const char *ip, const char *managed)
{
    char address[64] = "Not on a network";
    if (ip && ip[0]) snprintf(address, sizeof(address), "http://%s/", ip);
    const char *const lines[] = {name, address, managed};
    esp_err_t err = show_lines("No scenes installed yet", lines, managed && managed[0] ? 3 : 2, 0x1, false);
    if (err == ESP_OK) ESP_LOGI(TAG, "plain status screen rendered: %s", address);
    return err;
}

esp_err_t fos_status_screen_show_moving(unsigned seconds)
{
    char wait[48];
    unsigned minutes = (seconds + 59) / 60;
    snprintf(wait, sizeof(wait), "Takes about %u minute%s", minutes, minutes == 1 ? "" : "s");
    const char *const lines[] = {"Keep the power on", wait, "and happens only once.", "Your scenes are kept."};
    esp_err_t err = show_lines("Updating storage", lines, 4, 0x1, true);
    if (err == ESP_OK) ESP_LOGW(TAG, "the panel says /state is moving, about %u s", seconds);
    return err;
}
