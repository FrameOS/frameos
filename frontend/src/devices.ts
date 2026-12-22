import { usbDiskDevices } from './utils/usbDiskDevices'
import { cloudFrameSupportsSettingsFrom } from './utils/cloudFrameSettings'
import { hdmiPanels, hdmiPanelsMinVersion } from './utils/hdmiPanels'
import { Option, OptionGroup } from './components/Select'
import { Palette } from './types'

// To generate a new version:
// cd backend && python3 list_devices.py

export const devices: OptionGroup<Option>[] = [
  {
    label: 'Generic',
    options: [
      { value: 'web_only', label: 'Web only' },
      { value: 'framebuffer', label: 'HDMI / Framebuffer' },
      ...hdmiPanels.map(({ value, label }) => ({ value, label })),
      { value: 'http.upload', label: 'HTTP upload' },
      { value: 'android.frame', label: 'Android frame (app)' },
      { value: 'usb.disk', label: 'USB disk for a display that shows a USB stick (ESP32-S3)' },
    ],
  },
  {
    label: 'Pimoroni',
    options: [
      { value: 'pimoroni.inky_impression_4_2025', label: 'Pimoroni Inky Impression - 4.0" 2025 edition' },
      { value: 'pimoroni.inky_impression_4_7_color', label: 'Pimoroni Inky Impression - 4.0" 7-colour' },
      { value: 'pimoroni.inky_impression_5_7', label: 'Pimoroni Inky Impression - 5.7" 7-colour' },
      { value: 'pimoroni.inky_impression_7_3', label: 'Pimoroni Inky Impression - 7.3" 7-colour' },
      { value: 'pimoroni.inky_impression_7', label: 'Pimoroni Inky Impression - 7.3" 2025 edition' },
      { value: 'pimoroni.inky_impression_13', label: 'Pimoroni Inky Impression - 13.3" 2025 edition' },
      { value: 'pimoroni.inky_phat_4', label: 'Pimoroni Inky pHAT - 2.13" 4-colour' },
      { value: 'pimoroni.inky_phat_black', label: 'Pimoroni Inky pHAT - 2.13" black/white' },
      { value: 'pimoroni.inky_phat_red', label: 'Pimoroni Inky pHAT - 2.13" black/white/red' },
      { value: 'pimoroni.inky_phat_red_ht', label: 'Pimoroni Inky pHAT - 2.13" black/white/red high-temp' },
      { value: 'pimoroni.inky_phat_yellow', label: 'Pimoroni Inky pHAT - 2.13" black/white/yellow' },
      { value: 'pimoroni.inky_phat_ssd1608_black', label: 'Pimoroni Inky pHAT - 2.13" black/white (SSD1608)' },
      { value: 'pimoroni.inky_phat_ssd1608_red', label: 'Pimoroni Inky pHAT - 2.13" black/white/red (SSD1608)' },
      {
        value: 'pimoroni.inky_phat_ssd1608_yellow',
        label: 'Pimoroni Inky pHAT - 2.13" black/white/yellow (SSD1608)',
      },
      { value: 'pimoroni.inky_what_4', label: 'Pimoroni Inky wHAT - 4.2" 4-colour' },
      { value: 'pimoroni.inky_what_black', label: 'Pimoroni Inky wHAT - 4.2" black/white' },
      { value: 'pimoroni.inky_what_red', label: 'Pimoroni Inky wHAT - 4.2" black/white/red' },
      { value: 'pimoroni.inky_what_red_ht', label: 'Pimoroni Inky wHAT - 4.2" black/white/red high-temp' },
      { value: 'pimoroni.inky_what_yellow', label: 'Pimoroni Inky wHAT - 4.2" black/white/yellow' },
      { value: 'pimoroni.inky_what_ssd1683_black', label: 'Pimoroni Inky wHAT - 4.2" black/white (SSD1683)' },
      { value: 'pimoroni.inky_what_ssd1683_red', label: 'Pimoroni Inky wHAT - 4.2" black/white/red (SSD1683)' },
      {
        value: 'pimoroni.inky_what_ssd1683_yellow',
        label: 'Pimoroni Inky wHAT - 4.2" black/white/yellow (SSD1683)',
      },
      { value: 'pimoroni.inky_impression', label: 'Pimoroni Inky Impression - all others (Python driver)' },
      { value: 'pimoroni.inky_python', label: 'Pimoroni Inky other (Python driver)' },
      { value: 'pimoroni.hyperpixel2r', label: 'Pimoroni HyperPixel 2.1" Round' },
      { value: 'pimoroni.hyperpixel4', label: 'Pimoroni HyperPixel 4.0"' },
      { value: 'pimoroni.hyperpixel4_touch', label: 'Pimoroni HyperPixel 4.0" Touch' },
      { value: 'pimoroni.hyperpixel4sq', label: 'Pimoroni HyperPixel 4.0" Square' },
      { value: 'pimoroni.hyperpixel4sq_touch', label: 'Pimoroni HyperPixel 4.0" Square Touch' },
    ],
  },
  {
    label: 'Samsung',
    options: [
      {
        value: 'samsung.em32dx',
        label: 'Samsung EMDX 32" 1440x2560 Spectra 6 Color (EM32DX, over LAN)',
      },
      {
        value: 'samsung.em32dx_usb_thin',
        label:
          'Samsung EMDX 32" 1440x2560 Spectra 6 Color (EM32DX, ESP32-S3 on its USB as a stick, drawn by the server)',
      },
      {
        value: 'samsung.em32dx_usb',
        label:
          'Samsung EMDX 32" 1440x2560 Spectra 6 Color (EM32DX, ESP32-S3 on its USB as a stick, drawn by the board)',
      },
      {
        value: 'samsung.em32dx_net_thin',
        label:
          'Samsung EMDX 32" 1440x2560 Spectra 6 Color (EM32DX, ESP32-S3 on its USB, over the network, drawn by the server)',
      },
      {
        value: 'samsung.em32dx_net',
        label:
          'Samsung EMDX 32" 1440x2560 Spectra 6 Color (EM32DX, ESP32-S3 on its USB, over the network, drawn by the board)',
      },
      {
        value: 'samsung.em13dx',
        label: 'Samsung EMDX 13" 1600x1200 Spectra 6 Color (EM13DX, over LAN)',
      },
    ],
  },
  {
    label: 'Waveshare',
    options: [
      { value: 'waveshare.EPD_1in02d', label: 'Waveshare 1.02" (D) 128x80 Black/White' },
      { value: 'waveshare.EPD_1in54_DES', label: 'Waveshare 1.54" (DES) 152x152 Black/White' },
      { value: 'waveshare.EPD_1in54c', label: 'Waveshare 1.54" (C) 152x152 Black/White/Yellow' },
      { value: 'waveshare.EPD_1in54', label: 'Waveshare 1.54" 200x200 Black/White' },
      { value: 'waveshare.EPD_1in54_V2', label: 'Waveshare 1.54" (V2) 200x200 Black/White' },
      { value: 'waveshare.EPD_1in54b', label: 'Waveshare 1.54" (B) 200x200 Black/White/Red' },
      { value: 'waveshare.EPD_1in54b_V2', label: 'Waveshare 1.54" (B V2) 200x200 Black/White/Red' },
      { value: 'waveshare.EPD_1in64g', label: 'Waveshare 1.64" (G) 168x168 Black/White/Yellow/Red' },
      { value: 'waveshare.EPD_2in13_DES', label: 'Waveshare 2.13" (DES) 212x104 Black/White' },
      { value: 'waveshare.EPD_2in13b', label: 'Waveshare 2.13" (B) 212x104 Black/White/Red' },
      { value: 'waveshare.EPD_2in13b_V3', label: 'Waveshare 2.13" (B V3) 212x104 Black/White/Red' },
      { value: 'waveshare.EPD_2in13bc', label: 'Waveshare 2.13" (BC) 212x104 Black/White/Yellow' },
      { value: 'waveshare.EPD_2in13c', label: 'Waveshare 2.13" (C) 212x104 Black/White/Yellow' },
      { value: 'waveshare.EPD_2in13d', label: 'Waveshare 2.13" (D) 212x104 Black/White' },
      { value: 'waveshare.EPD_2in13', label: 'Waveshare 2.13" 250x122 Black/White' },
      { value: 'waveshare.EPD_2in13_V2', label: 'Waveshare 2.13" (V2) 250x122 Black/White' },
      { value: 'waveshare.EPD_2in13_V3', label: 'Waveshare 2.13" (V3) 250x122 Black/White' },
      { value: 'waveshare.EPD_2in13_V4', label: 'Waveshare 2.13" (V4) 250x122 Black/White' },
      { value: 'waveshare.EPD_2in13b_V4', label: 'Waveshare 2.13" (B V4) 250x122 Black/White/Red' },
      { value: 'waveshare.EPD_2in13g', label: 'Waveshare 2.13" (G) 250x122 Black/White/Yellow/Red' },
      { value: 'waveshare.EPD_2in13g_V2', label: 'Waveshare 2.13" (G V2) 250x122 Black/White/Yellow/Red' },
      { value: 'waveshare.EPD_2in15b', label: 'Waveshare 2.15" (B) 296x160 Black/White/Red' },
      { value: 'waveshare.EPD_2in15g', label: 'Waveshare 2.15" (G) 296x160 Black/White/Yellow/Red' },
      { value: 'waveshare.EPD_2in36g', label: 'Waveshare 2.36" (G) 296x168 Black/White/Yellow/Red' },
      { value: 'waveshare.EPD_2in66', label: 'Waveshare 2.66" 296x152 Black/White' },
      { value: 'waveshare.EPD_2in66b', label: 'Waveshare 2.66" (B) 296x152 Black/White/Red' },
      { value: 'waveshare.EPD_2in66g', label: 'Waveshare 2.66" (G) 360x184 Black/White/Yellow/Red' },
      { value: 'waveshare.EPD_2in7', label: 'Waveshare 2.7" 264x176 4 Grayscale' },
      { value: 'waveshare.EPD_2in7_V2', label: 'Waveshare 2.7" (V2) 264x176 4 Grayscale' },
      { value: 'waveshare.EPD_2in7b', label: 'Waveshare 2.7" (B) 264x176 Black/White/Red' },
      { value: 'waveshare.EPD_2in7b_V2', label: 'Waveshare 2.7" (B V2) 264x176 Black/White/Red' },
      { value: 'waveshare.EPD_2in9', label: 'Waveshare 2.9" 296x128 Black/White' },
      { value: 'waveshare.EPD_2in9_DES', label: 'Waveshare 2.9" (DES) 296x128 Black/White' },
      { value: 'waveshare.EPD_2in9_V2', label: 'Waveshare 2.9" (V2) 296x128 4 Grayscale' },
      { value: 'waveshare.EPD_2in9_V3', label: 'Waveshare 2.9" (V3) 296x128 4 Grayscale' },
      { value: 'waveshare.EPD_2in9b', label: 'Waveshare 2.9" (B) 296x128 Black/White/Red' },
      { value: 'waveshare.EPD_2in9b_V3', label: 'Waveshare 2.9" (B V3) 296x128 Black/White/Red' },
      { value: 'waveshare.EPD_2in9b_V4', label: 'Waveshare 2.9" (B V4) 296x128 Black/White/Red' },
      { value: 'waveshare.EPD_2in9bc', label: 'Waveshare 2.9" (BC) 296x128 Black/White/Yellow' },
      { value: 'waveshare.EPD_2in9c', label: 'Waveshare 2.9" (C) 296x128 Black/White/Yellow' },
      { value: 'waveshare.EPD_2in9d', label: 'Waveshare 2.9" (D) 296x128 Black/White' },
      { value: 'waveshare.EPD_3in0g', label: 'Waveshare 3.0" (G) 400x168 Black/White/Yellow/Red' },
      { value: 'waveshare.EPD_3in52', label: 'Waveshare 3.52" 360x240 Black/White' },
      { value: 'waveshare.EPD_3in52b', label: 'Waveshare 3.52" (B) 360x240 Black/White/Red' },
      { value: 'waveshare.EPD_3in97', label: 'Good Display 3.97" 800x480 Black/White' },
      {
        value: 'waveshare.EPD_3in97_SSD2677',
        label: 'Good Display 3.97" 800x480 Black/White (ESP32, SSD2677)',
      },
      { value: 'waveshare.EPD_3in7', label: 'Waveshare 3.7" 480x280 4 Grayscale' },
      { value: 'waveshare.EPD_4in0e', label: 'Waveshare 4.0" (E) 600x400 Spectra 6 Color' },
      { value: 'waveshare.EPD_4in01f', label: 'Waveshare 4.01" (F) 640x400 7 Color' },
      { value: 'waveshare.EPD_4in2', label: 'Waveshare 4.2" 400x300 4 Grayscale' },
      {
        value: 'waveshare.EPD_4in2_BW',
        label: 'Waveshare 4.2" 400x300 Black/White (ESP32, Elecrow CrowPanel 4.2")',
      },
      { value: 'waveshare.EPD_4in2_V2', label: 'Waveshare 4.2" (V2) 400x300 4 Grayscale' },
      { value: 'waveshare.EPD_4in2b', label: 'Waveshare 4.2" (B) 400x300 Black/White/Red' },
      { value: 'waveshare.EPD_4in2b_V2', label: 'Waveshare 4.2" (B V2) 400x300 Black/White/Red' },
      { value: 'waveshare.EPD_4in2b_V2_old', label: 'Waveshare 4.2" (B V2 OLD) 400x300 Black/White/Red' },
      { value: 'waveshare.EPD_4in2bc', label: 'Waveshare 4.2" (BC) 400x300 Black/White/Yellow' },
      { value: 'waveshare.EPD_4in2c', label: 'Waveshare 4.2" (C) 400x300 Black/White/Yellow' },
      { value: 'waveshare.EPD_4in2yr', label: 'PicPak 4.2" (YR) 400x300 Black/White/Yellow/Red' },
      { value: 'waveshare.EPD_4in26', label: 'Waveshare 4.26" 800x480 4 Grayscale' },
      {
        value: 'waveshare.EPD_4in26_X4PRO',
        label: 'XTEINK X4 Pro 4.26" 800x480 Black/White (ESP32, controller detected)',
      },
      {
        value: 'waveshare.EPD_4in26_UC8179',
        label: 'XTEINK X4 Pro 4.26" 800x480 Black/White (ESP32, UC8179)',
      },
      {
        value: 'waveshare.EPD_4in26_UC8279',
        label: 'XTEINK X4 Pro 4.26" 800x480 Black/White (ESP32, UC8279)',
      },
      { value: 'waveshare.EPD_4in37b', label: 'Waveshare 4.37" (B) 480x176 Black/White/Red' },
      { value: 'waveshare.EPD_4in37g', label: 'Waveshare 4.37" (G) 512x368 Black/White/Yellow/Red' },
      { value: 'waveshare.EPD_5in65f', label: 'Waveshare 5.65" (F) 600x448 7 Color' },
      { value: 'waveshare.EPD_5in79', label: 'Waveshare 5.79" 792x272 4 Grayscale' },
      {
        value: 'waveshare.EPD_5in79_BW',
        label: 'Good Display 5.79" 792x272 Black/White (ESP32, Elecrow CrowPanel 5.79")',
      },
      { value: 'waveshare.EPD_5in79b', label: 'Waveshare 5.79" (B) 792x272 Black/White/Red' },
      { value: 'waveshare.EPD_5in79g', label: 'Waveshare 5.79" (G) 792x272 Black/White/Yellow/Red' },
      { value: 'waveshare.EPD_5in83', label: 'Waveshare 5.83" 600x448 Black/White' },
      { value: 'waveshare.EPD_5in83b', label: 'Waveshare 5.83" (B) 600x448 Black/White/Red' },
      { value: 'waveshare.EPD_5in83bc', label: 'Waveshare 5.83" (BC) 600x448 Black/White/Yellow' },
      { value: 'waveshare.EPD_5in83c', label: 'Waveshare 5.83" (C) 600x448 Black/White/Yellow' },
      { value: 'waveshare.EPD_5in83_V2', label: 'Waveshare 5.83" (V2) 648x480 4 Grayscale' },
      { value: 'waveshare.EPD_5in83b_V2', label: 'Waveshare 5.83" (B V2) 648x480 Black/White/Red' },
      { value: 'waveshare.EPD_5in84', label: 'Waveshare 5.84" 768x256 Black/White' },
      { value: 'waveshare.EPD_7in3e', label: 'Waveshare 7.3" (E) 800x480 Spectra 6 Color' },
      {
        value: 'waveshare.rpi_zero_photopainter_7in3e',
        label: 'Waveshare 7.3" RPi Zero PhotoPainter - 800x480 Spectra 6 Color',
      },
      { value: 'waveshare.EPD_7in3f', label: 'Waveshare 7.3" (F) 800x480 7 Color' },
      { value: 'waveshare.EPD_7in3g', label: 'Waveshare 7.3" (G) 800x480 Black/White/Yellow/Red' },
      { value: 'waveshare.EPD_7in5', label: 'Waveshare 7.5" 640x384 Black/White' },
      { value: 'waveshare.EPD_7in5b', label: 'Waveshare 7.5" (B) 640x384 Black/White/Red' },
      { value: 'waveshare.EPD_7in5bc', label: 'Waveshare 7.5" (BC) 640x384 Black/White/Yellow' },
      { value: 'waveshare.EPD_7in5c', label: 'Waveshare 7.5" (C) 640x384 Black/White/Yellow' },
      { value: 'waveshare.EPD_7in5yr', label: 'TRMNL BWRY 7.5" (YR) 800x480 Black/White/Yellow/Red' },
      { value: 'waveshare.EPD_7in5_V2', label: 'Waveshare 7.5" (V2) 800x480 Black/White' },
      { value: 'waveshare.EPD_7in5_V2_gray', label: 'Waveshare 7.5" (V2 GRAY) 800x480 4 Grayscale' },
      { value: 'waveshare.EPD_7in5b_V2', label: 'Waveshare 7.5" (B V2) 800x480 Black/White/Red' },
      { value: 'waveshare.EPD_7in5b_V2_old', label: 'Waveshare 7.5" (B V2 OLD) 800x480 Black/White/Red' },
      { value: 'waveshare.EPD_7in5_HD', label: 'Waveshare 7.5" (HD) 880x528 Black/White' },
      { value: 'waveshare.EPD_7in5b_HD', label: 'Waveshare 7.5" (B HD) 880x528 Black/White/Red' },
      { value: 'waveshare.EPD_9in7e', label: 'Waveshare 9.7" (E) 1120x784 Spectra 6 Color' },
      { value: 'waveshare.EPD_10in2b', label: 'Waveshare 10.2" (B) 960x640 Black/White/Red' },
      { value: 'waveshare.EPD_10in3', label: 'Waveshare 10.3" 1872x1404 16 Grayscale' },
      { value: 'waveshare.EPD_12in48', label: 'Waveshare 12.48" 1304x984 Black/White' },
      { value: 'waveshare.EPD_12in48b', label: 'Waveshare 12.48" (B) 1304x984 Black/White/Red' },
      { value: 'waveshare.EPD_12in48b_V2', label: 'Waveshare 12.48" (B V2) 1304x984 Black/White/Red' },
      { value: 'waveshare.EPD_13in3b', label: 'Waveshare 13.3" (B) 960x680 Black/White/Red' },
      { value: 'waveshare.EPD_13in3k', label: 'Waveshare 13.3" (K) 960x680 4 Grayscale' },
      { value: 'waveshare.EPD_13in3e', label: 'Waveshare 13.3" (E) 1600x1200 Spectra 6 Color' },
    ],
  },
  {
    label: 'OLED',
    options: [{ value: 'oled.ssd1306_72x40', label: 'SSD1306 0.42" OLED 72x40 (ESP32 I2C)' }],
  },
  {
    label: 'LCD',
    options: [
      { value: 'lcd.st7701s_480x480', label: 'ST7701S 4.0" IPS LCD 480x480 (ESP32 RGB, SenseCAP Indicator)' },
      { value: 'lcd.ek9716_800x480', label: 'EK9716 7.0" IPS LCD 800x480 (ESP32 RGB, Sunton ESP32-8048S070)' },
      {
        value: 'lcd.sc7277_800x480',
        label: 'SC7277 7.0" IPS LCD 800x480 (ESP32 RGB, Elecrow CrowPanel Advance 7.0")',
      },
      {
        value: 'amoled.co5300_466x466',
        label: 'CO5300 1.75" round AMOLED 466x466 (ESP32 QSPI, Waveshare ESP32-S3-Touch-AMOLED-1.75)',
      },
      {
        value: 'amoled.co5300_480x480',
        label: 'CO5300 2.16" AMOLED 480x480 (ESP32 QSPI, Espressif ESP-Mosaico)',
      },
      {
        value: 'amoled.co5300_410x502',
        label: 'CO5300 2.06" AMOLED 410x502 (ESP32 QSPI, Waveshare ESP32-S3-Touch-AMOLED-2.06)',
      },
      {
        value: 'lcd.gc9309_240x296',
        label: 'GC9309 2.01" IPS LCD 240x296 (ESP32 SPI, Elecrow CrowPanel 2.01" watch)',
      },
      {
        value: 'lcd.st77961_360x360',
        label: 'ST77961 1.46" round IPS LCD 360x360 (ESP32 SPI, Elecrow CrowPanel 1.46" rotary)',
      },
      {
        value: 'lcd.st7789_320x240',
        label: 'ST7789 2.8" IPS LCD 320x240 (ESP32 SPI, Elecrow CrowPanel Advance 2.8")',
      },
      {
        value: 'rlcd.st7305_400x300',
        label: 'ST7305 4.2" reflective LCD 400x300 Black/White (ESP32 SPI, Waveshare ESP32-S3-RLCD-4.2)',
      },
    ],
  },
]

/**
 * The drivers a FrameOS Cloud frame can be switched to from its Settings
 * panel: every Linux driver but HTTP upload and the Samsung EMDX, whose
 * upload URL and display address and PIN are not settings the cloud may
 * push, and the USB disk, an ESP32-S3's panel chosen when it is flashed. A frame reporting a driver that is not in the
 * list (an older alias) keeps it as an option, so the field never renders
 * blank or silently proposes a different driver. The HDMI panels by name are
 * left out on a FrameOS from before them, which would load no driver for one.
 */
export function cloudDisplayDriverOptions(
  current?: string | null,
  frameosVersion?: string | null
): OptionGroup<Option>[] {
  const newer = cloudFrameSupportsSettingsFrom(hdmiPanelsMinVersion, frameosVersion)
    ? new Set<string>()
    : new Set(hdmiPanels.map(({ value }) => value))
  const groups = devices
    .map((group) => ({
      ...group,
      options: group.options.filter(
        (option) =>
          option.value !== 'http.upload' &&
          !newer.has(String(option.value)) &&
          !samsungEmdxDevices.has(String(option.value)) &&
          !usbDiskDevices.has(String(option.value))
      ),
    }))
    .filter((group) => group.options.length > 0)
  if (current && !groups.some((group) => group.options.some((option) => option.value === current))) {
    return [{ label: 'Current', options: [{ value: current, label: current }] }, ...groups]
  }
  return groups
}

/** Samsung's EMDX color e-paper, on the network (drivers/samsungEmdx). */
export const samsungEmdxDevices = new Set(['samsung.em32dx', 'samsung.em13dx'])

export {
  usbDiskDevices,
  usbDiskThinDevices,
  usbDiskEmdxDevices,
  usbDiskNetworkDevices,
  emdxStandbyOptions,
  usbDiskDeviceFolders,
  usbDiskDeviceInks,
  usbDiskInksOptions,
} from './utils/usbDiskDevices'

export const partialRefreshDevices = new Set(['waveshare.EPD_7in5_V2', 'waveshare.EPD_13in3b'])

export interface PartialRefreshDefaults {
  maxAreaPercent: number
  maxRefreshesBeforeFull: number
}

export const partialRefreshDefaultsByDevice: Record<string, PartialRefreshDefaults> = {
  'waveshare.EPD_7in5_V2': {
    maxAreaPercent: 15,
    maxRefreshesBeforeFull: 30,
  },
  'waveshare.EPD_13in3b': {
    maxAreaPercent: 100,
    maxRefreshesBeforeFull: 5,
  },
}

const colorNames = ['Black', 'White', 'Yellow', 'Red', 'Blue', 'Green']
export const spectraPalettes: Palette[] = [
  {
    name: 'FrameOS default',
    colorNames,
    colors: [
      '#191426', // Black
      '#b2c1c0', // White
      '#c7bb00', // Yellow
      '#6b1119', // Red
      '#18539a', // Blue
      '#2a5531', // Green
    ],
  },
  {
    name: 'Desaturated',
    colorNames,
    colors: [
      '#000000', // Black
      '#ffffff', // White
      '#ffff00', // Yellow
      '#ff0000', // Red
      '#0000ff', // Blue
      '#00ff00', // Green
    ],
  },
  {
    name: 'Pimoroni Saturated',
    colorNames,
    colors: [
      '#000000', // Black
      '#a1a4a5', // Gray
      '#d0be47', // Yellow
      '#9c484b', // Red
      '#3d3b5e', // Blue
      '#3a5b46', // Green
    ],
  },
  {
    name: 'Old default with more range',
    colorNames,
    colors: [
      '#000000', // Black
      '#ffffff', // White
      '#fff338', // Yellow
      '#bf0000', // Red
      '#6440ff', // Blue
      '#438a1c', // Green
    ],
  },
]

export const withCustomPalette: Record<string, Palette> = {
  'waveshare.EPD_13in3e': spectraPalettes[0],
  'waveshare.EPD_7in3e': spectraPalettes[0],
  'waveshare.rpi_zero_photopainter_7in3e': spectraPalettes[0],
  'waveshare.EPD_4in0e': spectraPalettes[0],
  'waveshare.EPD_9in7e': spectraPalettes[0],
  'pimoroni.inky_impression_4': spectraPalettes[0],
  'pimoroni.inky_impression_4_2025': spectraPalettes[0],
  'pimoroni.inky_impression_4_spectra6': spectraPalettes[0],
  'pimoroni.inky_impression_7': spectraPalettes[0],
  'pimoroni.inky_impression_7_2025': spectraPalettes[0],
  'pimoroni.inky_impression_13': spectraPalettes[0],
  'pimoroni.inky_impression_13_2025': spectraPalettes[0],
}

// Keep in sync with backend/app/tasks/buildroot_platforms.py. The old
// single-model 'raspberry-pi-zero-2-w' key folded into 'raspberry-pi-64';
// the backend still accepts it as an alias for frames saved before that.
export const BUILDROOT_RASPBERRY_PI_32 = 'raspberry-pi-32'
export const BUILDROOT_RASPBERRY_PI_64 = 'raspberry-pi-64'
export const BUILDROOT_RASPBERRY_PI_5 = 'raspberry-pi-5'

export const buildrootPlatforms: Option[] = [
  { value: BUILDROOT_RASPBERRY_PI_64, label: 'Raspberry Pi Zero 2 W / 3 / 4 (64-bit)' },
  { value: BUILDROOT_RASPBERRY_PI_32, label: 'Raspberry Pi Zero / Zero W / 1 (32-bit)' },
  { value: BUILDROOT_RASPBERRY_PI_5, label: 'Raspberry Pi 5 / CM5 (64-bit)' },
]

// The only legacy canonical keys the UI ever wrote; frames saved before the
// consolidation still store them. Maps them onto the platform whose image
// actually boots that board so selects render the right option.
const legacyBuildrootPlatforms: Record<string, string> = {
  'raspberry-pi-zero-2-w': BUILDROOT_RASPBERRY_PI_64,
  'raspberry-pi-zero-w': BUILDROOT_RASPBERRY_PI_32,
}

export function normalizeBuildrootPlatform(platform?: string | null): string {
  // '' is the backend's alias for its default platform too (buildroot_platforms.py).
  return legacyBuildrootPlatforms[platform ?? ''] ?? (platform || BUILDROOT_RASPBERRY_PI_64)
}

export const EMBEDDED_ESP32_S3 = 'esp32-s3'
export const EMBEDDED_ESP32_C3 = 'esp32-c3'
export const EMBEDDED_ESP32 = 'esp32'
/** The ESP32-S31 (the Espressif ESP-Mosaico): an S3's renderer on a RISC-V
 * chip, its own release image (`esp32-s31-generic`). */
export const EMBEDDED_ESP32_S31 = 'esp32-s31'
export const EMBEDDED_PICO_W = 'pico-w'
export const EMBEDDED_PICO_2W = 'pico-2w'
export const EMBEDDED_VIRTUAL = 'virtual'

export const embeddedPlatforms: Option[] = [
  { value: EMBEDDED_ESP32_S3, label: 'ESP32-S3' },
  { value: EMBEDDED_ESP32_S31, label: 'ESP32-S31' },
  // No PSRAM on supported C3 boards: firmware runs thin-client only.
  { value: EMBEDDED_ESP32_C3, label: 'ESP32-C3 (thin client)' },
  // The classic ESP32 (the WROOM-32 modules): no PSRAM either.
  { value: EMBEDDED_ESP32, label: 'ESP32 classic (thin client)' },
  // Pico family: generic UF2 flashed over BOOTSEL, provisioned over USB
  // serial — the backend never builds per-frame firmware for these.
  { value: EMBEDDED_PICO_W, label: 'Raspberry Pi Pico W (thin client)' },
  { value: EMBEDDED_PICO_2W, label: 'Raspberry Pi Pico 2 W (thin client)' },
  // No hardware at all: the backend renders the frame and serves it as an
  // image/page URL. Mirrors EMBEDDED_PLATFORMS["virtual"] in
  // backend/app/tasks/embedded_firmware.py.
  { value: EMBEDDED_VIRTUAL, label: 'Virtual frame (backend renderer)' },
]

// The ESP32-C3, the classic ESP32 and the Pico family have no PSRAM to render
// scenes on-device: their firmware runs thin-client only, with the backend
// doing the rendering. Used to tag hardware presets for those boards in the
// preset dropdowns. Matched exactly: every ESP32-S3 starts with "esp32".
export function isThinClientEmbeddedPlatform(platform?: string | null): boolean {
  return (
    platform === EMBEDDED_ESP32_C3 ||
    platform === EMBEDDED_ESP32 ||
    platform === EMBEDDED_PICO_W ||
    platform === EMBEDDED_PICO_2W
  )
}

// How the backend quantizes a virtual frame's rendered image.
// Mirrors VIRTUAL_COLOR_MODES in backend/app/api/virtual_frame.py.
export const virtualColorModes: Option[] = [
  { value: 'rgb', label: 'Full color' },
  { value: 'bw', label: 'Black & white' },
  { value: 'gray4', label: '4-level grayscale' },
  { value: 'bwyr', label: 'Black/White/Yellow/Red' },
  { value: 'sevencolor', label: '7-color ACeP' },
  { value: 'spectra6', label: 'Spectra 6' },
]

/** What a virtual frame shows on besides its links: a Samsung EMDX the backend
 * hands each picture to over the network (backend app/api/virtual_display.py),
 * at the display's own size. */
export const virtualDisplayOptions: Option[] = [
  { value: 'virtual', label: 'None: the links above' },
  { value: 'samsung.em32dx', label: 'Samsung EMDX 32" (EM32DX) on the network' },
  { value: 'samsung.em13dx', label: 'Samsung EMDX 13" (EM13DX) on the network' },
]

export const virtualDisplaySizes: Record<string, { width: number; height: number }> = {
  'samsung.em32dx': { width: 1440, height: 2560 },
  'samsung.em13dx': { width: 1600, height: 1200 },
}

export const rpiOSPlatforms: Option[] = [
  { value: '', label: 'Autodetect' },
  { value: 'pi.zerow', label: 'Raspberry Pi Zero W' },
  { value: 'pi.zerow2', label: 'Raspberry Pi Zero 2 W' },
  { value: 'pi.5', label: 'Raspberry Pi 5' },
  { value: 'pi.4', label: 'Raspberry Pi 4' },
  { value: 'pi', label: 'Raspberry Pi generic' },
  { value: 'debian', label: 'Debian generic' },
  { value: 'ubuntu', label: 'Ubuntu generic' },
]

export const modes: Option[] = [
  { value: 'rpios', label: 'Raspberry Pi OS' },
  { value: 'buildroot', label: 'Buildroot' },
  { value: 'embedded', label: 'Embedded (ESP32, Pico, virtual)' },
]
