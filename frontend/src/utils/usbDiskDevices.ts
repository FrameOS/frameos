// The USB disk's devices (docs/usb-disk.md), in a file of their own with no
// imports: frameRenderDevice.ts reads them, and it is compiled into the
// cloud's stricter build, which devices.ts and its catalogue are not.

/**
 * A display that shows what it finds on a USB stick, behind an ESP32-S3 that
 * is the stick (embedded/esp32 USB_DISK): any such display, and Samsung's
 * EMDX that way. The backend's USB_DISK_DEVICES.
 */
export const usbDiskDevices = new Set(['usb.disk', 'samsung.em32dx_usb', 'samsung.em32dx_usb_thin'])
/** The ones the control plane always renders for (a thin client). The backend's USB_DISK_THIN_DEVICES. */
export const usbDiskThinDevices = new Set(['samsung.em32dx_usb_thin'])
/** The folder each one's display reads, where it is not the stick's root. The backend's USB_DISK_DEVICE_FOLDERS. */
export const usbDiskDeviceFolders: Record<string, string> = {
  'samsung.em32dx_usb': 'SAMSUNG_E-Paper',
  'samsung.em32dx_usb_thin': 'SAMSUNG_E-Paper',
}
