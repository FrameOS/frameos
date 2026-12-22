import type { PanelPaletteKey } from "frameos-wasm";

// The live preview's Device menu: a frame people actually build, its panel's
// size and the inks it shows. Picking one resizes the preview and dithers it
// to that panel (a screen shows full colour), so a scene can be checked on
// the hardware it will meet in a couple of clicks. Sizes are the panel's
// native ones (the board tables in embedded/esp32/README.md and the drivers);
// the preview keeps the orientation it is in, and Rotate turns it.
export type PreviewDevice = {
  key: string;
  label: string;
  group: "E-paper" | "Screens";
  width: number;
  height: number;
  /** The dither palette its panel shows; null for a full-colour screen. */
  panel: PanelPaletteKey | null;
  /** Only the circle inside the panel shows: the preview is drawn round and
   * the runtime told so (`context.round`, docs/scene-guide.md "Round panels"). */
  round?: boolean;
  /** The radius, in panel pixels, of the corners the glass cuts off: the preview
   * is drawn with them and the runtime told so (`context.cornerRadius`,
   * docs/scene-guide.md "Rounded corners"; frameos/panel_shape.nim `panelCorners`). */
  corners?: number;
  /** The panel's diagonal where the frame's runtime knows it (its driver's name
   * says it): the automatic render scale goes by its density, as on the frame. */
  inches?: number;
};

export const previewDevices: PreviewDevice[] = [
  { group: "E-paper", height: 480, inches: 7.5, key: "reterminal-e1001", label: 'Seeed reTerminal E1001, 7.5" black and white', panel: "blackWhite", width: 800 },
  { group: "E-paper", height: 480, inches: 7.3, key: "reterminal-e1002", label: 'Seeed reTerminal E1002, 7.3" Spectra 6', panel: "spectra6", width: 800 },
  { group: "E-paper", height: 1404, inches: 10.3, key: "reterminal-e1003", label: 'Seeed reTerminal E1003, 10.3" 16 greys', panel: "sixteenGray", width: 1872 },
  { group: "E-paper", height: 1200, inches: 13.3, key: "reterminal-e1004", label: 'Seeed reTerminal E1004, 13.3" Spectra 6', panel: "spectra6", width: 1600 },
  { group: "E-paper", height: 480, inches: 3.97, key: "reterminal-sticky", label: 'Seeed reTerminal Sticky, 3.97" 4 greys', panel: "fourGray", width: 800 },
  { group: "E-paper", height: 480, key: "waveshare-photopainter", label: 'Waveshare PhotoPainter, 7.3" Spectra 6', panel: "spectra6", width: 800 },
  { group: "E-paper", height: 1200, inches: 13.3, key: "waveshare-13in3e6", label: 'Waveshare 13.3" Spectra 6', panel: "spectra6", width: 1600 },
  { group: "E-paper", height: 480, inches: 7.5, key: "waveshare-7in5", label: 'Waveshare 7.5" black and white', panel: "blackWhite", width: 800 },
  { group: "E-paper", height: 272, key: "crowpanel-5in79", label: 'Elecrow CrowPanel 5.79" 4 greys', panel: "fourGray", width: 792 },
  { group: "E-paper", height: 300, key: "crowpanel-epd-4in2", label: 'Elecrow CrowPanel 4.2" black and white', panel: "blackWhite", width: 400 },
  { group: "E-paper", height: 448, key: "inky-impression-5in7", label: 'Pimoroni Inky Impression 5.7" 7 colour', panel: "sevenColor", width: 600 },
  { group: "E-paper", height: 480, key: "inky-impression-7in3", label: 'Pimoroni Inky Impression 7.3" Spectra 6', panel: "spectra6", width: 800 },
  { group: "E-paper", height: 1200, inches: 13.3, key: "inky-impression-13in3", label: 'Pimoroni Inky Impression 13.3" Spectra 6', panel: "spectra6", width: 1600 },
  { group: "E-paper", height: 480, key: "inky-frame-7in3", label: 'Pimoroni Inky Frame 7.3" Spectra 6', panel: "spectra6", width: 800 },
  { group: "Screens", height: 480, key: "sensecap-indicator", label: 'Seeed SenseCAP Indicator, 4" LCD', panel: null, width: 480 },
  { group: "Screens", height: 480, key: "hyperpixel-4", label: "Pimoroni HyperPixel 4.0", panel: null, width: 800 },
  { group: "Screens", height: 480, key: "hyperpixel-2-round", label: "Pimoroni HyperPixel 2.1 Round", panel: null, round: true, width: 480 },
  { group: "Screens", height: 1080, inches: 5, key: "waveshare-hdmi-5in-round", label: 'Waveshare 5" HDMI LCD, round', panel: null, round: true, width: 1080 },
  { group: "Screens", height: 1080, inches: 7, key: "waveshare-hdmi-7in-round", label: 'Waveshare 7" HDMI LCD, round', panel: null, round: true, width: 1080 },
  { group: "Screens", height: 1080, inches: 8.2, key: "waveshare-hdmi-8in2-round", label: 'Waveshare 8.2" HDMI LCD, round', panel: null, round: true, width: 1080 },
  { corners: 66, group: "Screens", height: 296, key: "crowpanel-watch-2in01", label: 'Elecrow CrowPanel 2.01" watch', panel: null, width: 240 },
  { group: "Screens", height: 240, key: "crowpanel-advance-2in8", label: 'Elecrow CrowPanel Advance 2.8"', panel: null, width: 320 },
  { group: "Screens", height: 360, key: "crowpanel-rotary-1in46", label: 'Elecrow CrowPanel 1.46" rotary, round', panel: null, round: true, width: 360 },
  { group: "Screens", height: 466, key: "waveshare-amoled-1in75", label: 'Waveshare ESP32-S3-Touch-AMOLED-1.75, round', panel: null, round: true, width: 466 },
  { corners: 114, group: "Screens", height: 502, key: "waveshare-amoled-2in06", label: 'Waveshare ESP32-S3-Touch-AMOLED-2.06 watch', panel: null, width: 410 },
  { corners: 76, group: "Screens", height: 480, key: "espressif-esp-mosaico", label: 'Espressif ESP-Mosaico, 2.16" AMOLED', panel: null, width: 480 },
  { group: "Screens", height: 480, key: "pi-touch-display", label: 'Raspberry Pi Touch Display, 7"', panel: null, width: 800 },
  { group: "Screens", height: 1280, key: "pi-touch-display-2", label: 'Raspberry Pi Touch Display 2, 7"', panel: null, width: 720 },
  { group: "Screens", height: 1080, key: "screen-1080p", label: "TV or monitor, 1080p", panel: null, width: 1920 },
  { group: "Screens", height: 2160, key: "screen-4k", label: "TV or monitor, 4K", panel: null, width: 3840 },
];

/** The Device menu entry a frame's own scene page starts its preview on, by
 * the frame's `device`: a round panel's, so its scenes are seen in the circle
 * (frameos/panel_shape.nim `panelIsRound`), and glass with rounded corners
 * (`panelCorners`); undefined for any other. */
export function previewDeviceKeyForFrame(device: string | null | undefined): string | undefined {
  if (device === "pimoroni.hyperpixel2r") {
    return "hyperpixel-2-round";
  }
  if (device === "hdmi.waveshare_5in0_1080x1080") {
    return "waveshare-hdmi-5in-round";
  }
  if (device === "hdmi.waveshare_7in0_1080x1080") {
    return "waveshare-hdmi-7in-round";
  }
  if (device === "hdmi.waveshare_8in2_1080x1080") {
    return "waveshare-hdmi-8in2-round";
  }
  if (device === "amoled.co5300_466x466") {
    return "waveshare-amoled-1in75";
  }
  if (device === "amoled.co5300_410x502") {
    return "waveshare-amoled-2in06";
  }
  if (device === "amoled.co5300_480x480") {
    return "espressif-esp-mosaico";
  }
  if (device === "lcd.gc9309_240x296") {
    return "crowpanel-watch-2in01";
  }
  return undefined;
}

export function previewDeviceFor(key: string | null | undefined): PreviewDevice | null {
  return previewDevices.find((device) => device.key === key) ?? null;
}

/** The device's size turned to the orientation the preview is in now (a
 * square panel has none). */
export function previewDeviceSize(
  device: PreviewDevice,
  current: { width: number; height: number },
): { width: number; height: number } {
  const portrait = current.height > current.width;
  const devicePortrait = device.height > device.width;
  if (device.width === device.height || portrait === devicePortrait) {
    return { height: device.height, width: device.width };
  }
  return { height: device.width, width: device.height };
}

/** Whether the preview is at the device's size, either way round. */
export function previewShowsDevice(
  device: PreviewDevice,
  viewport: { width: number; height: number },
): boolean {
  return (
    (viewport.width === device.width && viewport.height === device.height) ||
    (viewport.width === device.height && viewport.height === device.width)
  );
}
