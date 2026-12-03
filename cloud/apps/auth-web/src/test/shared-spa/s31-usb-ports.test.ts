// An ESP32-S31 (the ESP-Mosaico) is two USB devices on one port: FrameOS's
// console (esp_tinyusb's CDC, 303a:4001) and the ROM's download device. The
// flashers tell them apart by their ids and restart the console into the
// download mode by its control lines (embedded/esp32/main/fos_usb_reset.c).
import { describe, expect, it } from "vitest";
import {
  isRomUsbOtgPort,
  isS31FrameosConsolePort,
} from "../../../../../../frontend/src/models/embeddedUsbLogsModel";
import { s31DownloadPort } from "../../../../../../frontend/src/scenes/workspace/s31DownloadPort";

type Signals = { dataTerminalReady: boolean; requestToSend: boolean };

function fakePort(usbVendorId: number | undefined, usbProductId: number | undefined) {
  const signals: Signals[] = [];
  const calls: string[] = [];
  const port = {
    getInfo: () => ({ usbVendorId, usbProductId }),
    open: async () => {
      calls.push("open");
    },
    close: async () => {
      calls.push("close");
    },
    setSignals: async (next: Signals) => {
      signals.push(next);
    },
  };
  return { port: port as unknown as SerialPort, signals, calls };
}

describe("an ESP32-S31's two USB devices", () => {
  it("knows FrameOS's console from the ROM's download device", () => {
    const console = fakePort(0x303a, 0x4001).port;
    const rom = fakePort(0x303a, 0x0009).port;
    expect(isS31FrameosConsolePort(console)).toBe(true);
    expect(isRomUsbOtgPort(console)).toBe(false);
    expect(isS31FrameosConsolePort(rom)).toBe(false);
    expect(isRomUsbOtgPort(rom)).toBe(true);
  });

  it("takes an S3's USB-Serial/JTAG and a USB-UART bridge for neither", () => {
    for (const port of [fakePort(0x303a, 0x1001).port, fakePort(0x1a86, 0x7523).port, fakePort(undefined, undefined).port]) {
      expect(isS31FrameosConsolePort(port)).toBe(false);
      expect(isRomUsbOtgPort(port)).toBe(false);
    }
  });
});

describe("s31DownloadPort", () => {
  it("flashes any other port as it is, without opening it", async () => {
    const jtag = fakePort(0x303a, 0x1001);
    const asked: string[] = [];
    const port = await s31DownloadPort(jtag.port, () => undefined, async (message) => {
      asked.push(message);
      return null;
    });
    expect(port).toBe(jtag.port);
    expect(jtag.calls).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("restarts FrameOS's console into the download mode and takes the port the person chooses", async () => {
    const console = fakePort(0x303a, 0x4001);
    const rom = fakePort(0x303a, 0x0009);
    const told: string[] = [];
    const asked: string[] = [];
    const port = await s31DownloadPort(
      console.port,
      (message) => told.push(message),
      async (message) => {
        asked.push(message);
        return rom.port;
      },
    );
    expect(port).toBe(rom.port);
    // esptool's classic reset: EN low (RTS), then IO0 low (DTR) as EN rises.
    expect(console.signals).toEqual([
      { dataTerminalReady: false, requestToSend: true },
      { dataTerminalReady: true, requestToSend: false },
      { dataTerminalReady: false, requestToSend: false },
    ]);
    expect(console.calls).toEqual(["open", "close"]);
    expect(told).toEqual(["Restarting the board into its download mode"]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/another USB device/);
  });

  it("says what to do when nobody chooses the download device", async () => {
    const console = fakePort(0x303a, 0x4001);
    await expect(s31DownloadPort(console.port, () => undefined, async () => null)).rejects.toThrow(
      /download mode now, as another USB device/,
    );
    await expect(s31DownloadPort(fakePort(0x303a, 0x4001).port, () => undefined, undefined)).rejects.toThrow(
      /hold BOOT while you press RESET/,
    );
  });
});
