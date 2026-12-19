// The USB disk's devices (docs/usb-disk.md), in a file of their own with no
// imports: frameRenderDevice.ts reads them, and it is compiled into the
// cloud's stricter build, which devices.ts and its catalogue are not.

/**
 * A display that shows what it finds on a USB stick, behind an ESP32-S3 that
 * is the stick (embedded/esp32 USB_DISK): any such display, and Samsung's
 * EMDX that way, or with the pictures handed to it over the network by the
 * board on its USB port. The backend's USB_DISK_DEVICES.
 */
export const usbDiskDevices = new Set([
  'usb.disk',
  'samsung.em32dx_usb',
  'samsung.em32dx_usb_thin',
  'samsung.em32dx_net',
  'samsung.em32dx_net_thin',
])
/** The ones the control plane always renders for (a thin client). The backend's USB_DISK_THIN_DEVICES. */
export const usbDiskThinDevices = new Set(['samsung.em32dx_usb_thin', 'samsung.em32dx_net_thin'])
/** The ones whose board hands the pictures over the network (`picture_via`). The backend's USB_DISK_NETWORK_DEVICES. */
export const usbDiskNetworkDevices = new Set(['samsung.em32dx_net', 'samsung.em32dx_net_thin'])
/**
 * The ones that are a Samsung EMDX, which the board reads over the network for
 * its battery and sets to a network standby (`emdx_host`, `emdx_pin`,
 * `emdx_standby`). The backend's USB_DISK_EMDX_DEVICES.
 */
export const usbDiskEmdxDevices = new Set([
  'samsung.em32dx_usb',
  'samsung.em32dx_usb_thin',
  'samsung.em32dx_net',
  'samsung.em32dx_net_thin',
])
/** The folder each one's display reads, where it is not the stick's root. The backend's USB_DISK_DEVICE_FOLDERS. */
export const usbDiskDeviceFolders: Record<string, string> = {
  'samsung.em32dx_usb': 'SAMSUNG_E-Paper',
  'samsung.em32dx_usb_thin': 'SAMSUNG_E-Paper',
  'samsung.em32dx_net': 'SAMSUNG_E-Paper',
  'samsung.em32dx_net_thin': 'SAMSUNG_E-Paper',
}
/**
 * The picture each one is told: the display's own shape (the EM32DX's glass is
 * portrait; a frame hung the other way is turned 90 or 270). The backend's
 * device_dimensions.
 */
export const usbDiskDeviceSizes: Record<string, [number, number]> = {
  'usb.disk': [1920, 1080],
  'samsung.em32dx_usb': [1440, 2560],
  'samsung.em32dx_usb_thin': [1440, 2560],
  'samsung.em32dx_net': [1440, 2560],
  'samsung.em32dx_net_thin': [1440, 2560],
}
/**
 * The inks each one's display has, where a picture is dithered to them
 * (`usb_inks`, docs/usb-disk.md "Colors"); any other is `rgb`. The backend's
 * USB_DISK_DEVICE_INKS.
 */
export const usbDiskDeviceInks: Record<string, string> = {
  'samsung.em32dx_usb': 'spectra6',
  'samsung.em32dx_usb_thin': 'spectra6',
  'samsung.em32dx_net': 'spectra6',
  'samsung.em32dx_net_thin': 'spectra6',
}
/** What `picture_via` can say, for the settings forms. */
export const usbDiskPictureViaOptions = [
  { value: 'usb', label: 'As a USB stick on its port' },
  { value: 'network', label: 'Over the network (the board on its USB port for power)' },
]
/** What `emdx_standby` can say, for the settings forms. */
export const emdxStandbyOptions = [
  { value: 'off', label: "Off: the display's Wi-Fi sleeps with it (saves its battery)" },
  { value: 'on', label: 'On: reachable while it sleeps (drains its battery)' },
  { value: 'keep', label: 'Leave it as the display has it' },
]
/** An EMDX's address as the firmware takes it (fos_mdc_host_ok): an IPv4 address or a host name, no port. */
export function emdxHostOk(host: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(host)
}
/** An EMDX's PIN as the firmware takes it (fos_mdc_pin_ok): 1 to 16 digits. */
export function emdxPinOk(pin: string): boolean {
  return /^[0-9]{1,16}$/.test(pin)
}
/** What `usb_inks` can say, for the settings forms. */
export const usbDiskInksOptions = [
  { value: 'rgb', label: 'Any color: the picture as it is' },
  { value: 'spectra6', label: 'Spectra 6: six inks, dithered by FrameOS (Samsung EMDX)' },
]

/**
 * The settings a board of this device starts with where no backend device names
 * it: what FrameOS Cloud's flasher sets on the board's console and seeds the new
 * frame's settings with (the claim token's `settings`, docs/usb-disk.md). Each key
 * is a cloud contract setting AND a console key of the same name. `emdx`: the
 * release written takes the display's settings (`picture_via`, `emdx_standby`:
 * 2026.12.7), which an older one answers "unknown key" to.
 */
export function usbDiskDeviceSettings(
  device: string,
  { emdx }: { emdx: boolean }
): Record<string, string | number> | null {
  const size = usbDiskDeviceSizes[device]
  if (!size) {
    return null
  }
  return {
    usb_folder: usbDiskDeviceFolders[device] ?? '/',
    usb_width: size[0],
    usb_height: size[1],
    usb_inks: usbDiskDeviceInks[device] ?? 'rgb',
    ...(usbDiskThinDevices.has(device) ? { render_mode: 'remote' } : {}),
    ...(emdx && usbDiskNetworkDevices.has(device) ? { picture_via: 'network' } : {}),
    // An EMDX's Wi-Fi sleeps with it (fos_emdx.h): the board reaches it
    // while it is awake, and one on its network as it sleeps spends its battery on it.
    ...(emdx && usbDiskEmdxDevices.has(device) ? { emdx_standby: 'off' } : {}),
  }
}
