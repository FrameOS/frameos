#pragma once

#include "esp_err.h"

/* The frame's status as lines of text, without Nim or pixie: what the panel
 * shows when the runtime cannot draw its status screen (the system app
 * system/apps/statusScreen, docs/system-apps.md "The plain status screen"). */

/* The setup hotspot: its network, its passphrase, the setup page. */
esp_err_t fos_status_screen_show_portal(const char *ssid, const char *psk, const char *ip);
/* No scene to show: the frame's name, its address (`ip`, "" off a network)
 * and who manages it (`managed`, "" for nobody). */
esp_err_t fos_status_screen_show_status(const char *name, const char *ip, const char *managed);
