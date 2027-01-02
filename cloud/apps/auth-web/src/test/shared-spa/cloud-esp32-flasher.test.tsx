// @vitest-environment jsdom
//
// The ESP32 browser flasher inside the workspace's "Add frame" panel. It lives
// in cloud-frontend/, which has no test runner, so it is tested from auth-web's
// vitest across the package boundary (see the other shared-spa tests).
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootWaitFailureMessage,
  browserTimeZone,
  cloudRenderedRoomError,
  describeSerialPort,
  Esp32CloudFlasher,
  layoutMatchedPlatform,
  pinsSpecError,
  wifiInputError,
} from "../../../../../../cloud-frontend/src/components/Esp32CloudFlasher";
import { resetReleaseListingCacheForTests } from "../../../../../../cloud-frontend/src/lib/release-lookup";
import { overrideReleaseSigningKeyForTests } from "../../../../../../frontend/src/utils/releaseSigning";
import { testSigningKey } from "./fixtures/releaseSigning";

// esptool-js drives real USB hardware; the tests only care that the flasher
// calls it, hands the port back, and provisions afterwards.
const esptool = vi.hoisted(() => {
  const calls = {
    disconnects: 0,
    main: vi.fn(() => Promise.resolve()),
    writeFlash: vi.fn((_options: unknown) => Promise.resolve()),
    // The SPI flash id the stub reads; its third byte is the size (0x17 =
    // 8 MB, 0x18 = 16 MB — esptool's DETECTED_FLASH_SIZES). null = the
    // fake loader has no readFlashId at all, like an older esptool-js.
    flashId: null as number | null,
    // What esptool says it is talking to (esptool-js CHIP_NAME).
    chipName: "ESP32-S3",
  };
  return {
    calls,
    module: {
      ESPLoader: class {
        chip = { CHIP_NAME: calls.chipName };
        DETECTED_FLASH_SIZES = { 0x16: "4MB", 0x17: "8MB", 0x18: "16MB", 0x19: "32MB" };
        after() {
          return Promise.resolve();
        }
        main() {
          return calls.main();
        }
        readFlashId() {
          return calls.flashId === null ? Promise.reject(new Error("no flash id")) : Promise.resolve(calls.flashId);
        }
        writeFlash(options: unknown) {
          return calls.writeFlash(options);
        }
        // The post-flash reset pokes RTC watchdog registers over the stub
        // protocol (watchdogResetAfterFlash) instead of pulsing DTR/RTS.
        writeReg() {
          return Promise.resolve();
        }
      },
      Transport: class {
        disconnect() {
          calls.disconnects += 1;
          return Promise.resolve();
        }
        setDTR() {
          return Promise.resolve();
        }
        setRTS() {
          return Promise.resolve();
        }
      },
    },
  };
});

// Mocked through the flasher's own loader module, not the bare "esptool-js"
// specifier: this package does not depend on esptool-js, so the specifier
// would resolve somewhere else (or nowhere) and the real driver would load.
vi.mock("../../../../../../cloud-frontend/src/lib/esptool", () => ({
  loadEsptool: () => Promise.resolve(esptool.module),
}));

const fetchMock = vi.fn<typeof fetch>();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const firmwareBytes = new Uint8Array(64).fill(0xa5);
// Current releases publish the all-panels build plus a transitional copy
// under the old single-panel name (docker-publish-multi.yml esp32 job).
const metadataPayload = {
  assets: [
    {
      name: "frameos-1.2.3-esp32-s3-generic.bin",
      platform: "esp32-s3-generic",
      size: firmwareBytes.length,
    },
    {
      name: "frameos-1.2.3-esp32-s3-epd7in5v2.bin",
      platform: "esp32-s3-epd7in5v2",
      size: firmwareBytes.length,
    },
    {
      name: "frameos-1.2.3-esp32-c3-generic.bin",
      platform: "esp32-c3-generic",
      size: firmwareBytes.length,
    },
    {
      name: "frameos-1.2.3-esp32-generic.bin",
      platform: "esp32-generic",
      size: firmwareBytes.length,
    },
    {
      name: "frameos-1.2.3-raspberry-pi-64-buildroot.img.gz",
      platform: "raspberry-pi-64",
      size: 1024,
    },
  ],
  release: "v1.2.3",
};
// A release from before the runtime panel table shipped.
const legacyMetadataPayload = {
  assets: metadataPayload.assets.filter(
    (asset) => asset.platform !== "esp32-s3-generic",
  ),
  release: "v1.0.0",
};

interface FakePort {
  close(): Promise<void>;
  closes: number;
  open(options: { baudRate: number }): Promise<void>;
  push(text: string): void;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  writes: string[];
}

// A serial port whose console answers scripted replies. `onOpen` decides what
// the "device" does when the flasher reopens the port for provisioning.
function createPort(options: {
  onCommand?: (port: FakePort, command: string) => void;
  onOpen?: (port: FakePort, controls: { endStream(): void }) => void;
}): FakePort {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const port: FakePort = {
    close: () => {
      port.closes += 1;
      return Promise.resolve();
    },
    closes: 0,
    open: () => {
      port.readable = new ReadableStream<Uint8Array>({
        start(streamController) {
          controller = streamController;
        },
      });
      port.writable = new WritableStream<Uint8Array>({
        write(chunk) {
          const command = decoder.decode(chunk).trim();
          port.writes.push(command);
          options.onCommand?.(port, command);
        },
      });
      options.onOpen?.(port, {
        endStream: () => {
          controller?.close();
        },
      });
      return Promise.resolve();
    },
    push: (text) => {
      controller?.enqueue(encoder.encode(text));
    },
    readable: null,
    writable: null,
    writes: [],
  };
  return port;
}

// A healthy device: prompt after boot, prompt after every `set`, and the
// reboot acknowledgement for `wifi`/`restart`.
function createHealthyPort(): FakePort {
  return createPort({
    onCommand: (port, command) => {
      if (command.startsWith("wifi ") || command === "restart") {
        port.push("wifi credentials saved, restarting...\n");
        return;
      }
      port.push("ok: set\nframeos>");
    },
    onOpen: (port) => {
      port.push("boot log…\nframeos>");
    },
  });
}

function stubSerial(port: FakePort) {
  Object.defineProperty(navigator, "serial", {
    configurable: true,
    value: { requestPort: () => Promise.resolve(port) },
  });
}

// Every image is checked against the release signature before it is written
// (releaseFirmware.ts verifyReleaseImage): the fake cloud signs what it
// serves with a throwaway key, AS that release's image for the platform the
// URL names, and the verifier is pointed at that key.
const signingKey = testSigningKey();

function signatureResponse(url: string, release = "v1.2.3", bytes: Uint8Array = firmwareBytes) {
  const platform = new URL(url, "http://x").searchParams.get("platform") ?? "";
  return Promise.resolve(
    new Response(signingKey.minisigFor(bytes, { signedAs: `frameos-${release.replace(/^v/, "")}-${platform}.bin` })),
  );
}

function mockCloudApi(
  firmware: () => Promise<Response> = () =>
    Promise.resolve(
      new Response(firmwareBytes.slice(), {
        headers: { "content-type": "application/octet-stream" },
      }),
    ),
  metadata: typeof metadataPayload = metadataPayload,
  // The enrollment watcher's frames-list snapshot/polling. Defaults to an
  // account with no frames that never gains one.
  frames: () => unknown[] = () => [],
  // GET /api/account/usage's cloud_rendered_frames: the room an ESP32-C3
  // takes. Defaults to a plan with one free.
  cloudRendered: { count: number; max_count: number } = { count: 0, max_count: 1 },
  // The store's index for the release: what a new frame can start with.
  // Defaults to a store that is down, where there is nothing to pick.
  store: unknown = null,
) {
  fetchMock.mockImplementation((input) => {
    const url = String(input);
    if (url === "/api/frames/firmware") {
      return Promise.resolve(Response.json(metadata));
    }
    if (url.startsWith("/api/frames/firmware?") && url.endsWith("&signature=1")) {
      return signatureResponse(url, metadata.release);
    }
    if (url.startsWith("/api/frames/firmware?")) {
      return firmware();
    }
    if (url === "/api/frames/claim-tokens") {
      return Promise.resolve(Response.json({ claim_token: "FRCT_minted" }));
    }
    if (url === "/api/frames") {
      return Promise.resolve(Response.json({ frames: frames() }));
    }
    if (url === "/api/account/usage") {
      return Promise.resolve(Response.json({ usage: { cloud_rendered_frames: cloudRendered } }));
    }
    if (url === "/api/flasher/events") {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (url === "/api/store/1.2.3/repository.json") {
      return Promise.resolve(store ? Response.json(store) : new Response(null, { status: 503 }));
    }
    // flash.frameos.net's samples, which its sets of scenes are lists of. Not
    // there unless a test says so: the picker then offers its few alone.
    if (url === "/frames-app/flasher-scenes/index.json") {
      return Promise.resolve(sampleIndex ? Response.json(sampleIndex) : new Response(null, { status: 404 }));
    }
    return Promise.reject(new Error(`unexpected fetch: ${url}`));
  });
}

let sampleIndex: { samples: unknown[] } | null = null;

function fetchedUrls() {
  return fetchMock.mock.calls.map(([input]) => String(input));
}

// The counts a run sent (frontend/src/utils/flasherEvents.ts).
function flashCounts() {
  return fetchMock.mock.calls
    .filter(([input]) => String(input) === "/api/flasher/events")
    .map(([, init]) => JSON.parse(String(init?.body)) as { event: string; properties: Record<string, unknown> });
}

// What the flasher writes for the zone this test process runs in — the same
// Intl lookup the component makes, so the expectation holds on any machine
// (and is empty where the runtime reports no usable zone).
function timeZoneWrites() {
  const zone = browserTimeZone();
  return zone ? [`set time_zone "${zone}"`] : [];
}

function clickFlash() {
  fireEvent.click(screen.getByRole("button", { name: /connect & flash/i }));
}

// A frame name and a hardware choice are both required before flashing (there
// is no default board any more). Fill them the way a real flash would.
async function fillRequiredFields(hardware = "panel:EPD_7in5_V2") {
  fireEvent.change(screen.getByLabelText("Frame name"), {
    target: { value: "Kitchen" },
  });
  fireEvent.change(await screen.findByLabelText("Frame hardware"), {
    target: { value: hardware },
  });
}

beforeEach(() => {
  // The listing is memoised in the browser; each test mocks its own release.
  resetReleaseListingCacheForTests();
  vi.stubGlobal("fetch", fetchMock);
  overrideReleaseSigningKeyForTests(signingKey.publicKeyBase64);
});

afterEach(() => {
  cleanup();
  sampleIndex = null;
  overrideReleaseSigningKeyForTests(undefined);
  fetchMock.mockReset();
  esptool.calls.main.mockReset();
  esptool.calls.main.mockImplementation(() => Promise.resolve());
  esptool.calls.writeFlash.mockReset();
  esptool.calls.writeFlash.mockImplementation(() => Promise.resolve());
  esptool.calls.flashId = null;
  esptool.calls.chipName = "ESP32-S3";
  esptool.calls.disconnects = 0;
  vi.unstubAllGlobals();
  delete (navigator as { serial?: unknown }).serial;
});

describe("the WiFi password field", () => {
  // flash.frameos.net's field (components/WifiPasswordInput.tsx): masked, with
  // an eye to read back what was typed.
  it("is masked until its eye is pressed", async () => {
    mockCloudApi();
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    const password = await screen.findByLabelText<HTMLInputElement>("WiFi password");
    fireEvent.change(password, { target: { value: "correct horse" } });
    expect(password.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "Show the password" }));
    expect(password.type).toBe("text");
    expect(password.value).toBe("correct horse");
    fireEvent.click(screen.getByRole("button", { name: "Hide the password" }));
    expect(password.type).toBe("password");
  });
});

describe("cloudRenderedRoomError", () => {
  it("says what the plan lacks when it has no room for one more frame drawn by the cloud", () => {
    expect(cloudRenderedRoomError({ cloud_rendered_frames: { count: 0, max_count: 0 } })).toMatch(/needs a paid plan/);
    expect(cloudRenderedRoomError({ cloud_rendered_frames: { count: 3, max_count: 3 } })).toMatch(
      /has 3 frames drawn by FrameOS Cloud, and all of them are in use/,
    );
    expect(cloudRenderedRoomError({ cloud_rendered_frames: { count: 1, max_count: 1 } })).toMatch(/has 1 frame drawn/);
  });

  it("refuses nothing when there is room or the payload says nothing", () => {
    expect(cloudRenderedRoomError({ cloud_rendered_frames: { count: 2, max_count: 3 } })).toBeUndefined();
    expect(cloudRenderedRoomError(null)).toBeUndefined();
    expect(cloudRenderedRoomError({})).toBeUndefined();
    expect(cloudRenderedRoomError({ cloud_rendered_frames: { count: "1", max_count: 0 } })).toBeUndefined();
  });
});

describe("wifiInputError", () => {
  it("rejects line breaks and control characters that would inject a second command", () => {
    expect(wifiInputError("MyNet\nrestart", "")).toMatch(/line breaks/);
    expect(wifiInputError("MyNet", "hunter2\r")).toMatch(/line breaks/);
    expect(wifiInputError("MyNet\u0007", "")).toMatch(/line breaks/);
  });

  it("accepts spaces — the device console understands quoted arguments", () => {
    expect(wifiInputError("My Home WiFi", "pass phrase")).toBeUndefined();
  });

  it("enforces the 802.11 length limits", () => {
    expect(wifiInputError("x".repeat(33), "")).toMatch(/at most 32/);
    expect(wifiInputError("MyNet", "x".repeat(65))).toMatch(/at most 64/);
  });
});

describe("bootWaitFailureMessage", () => {
  // A 32 MB board formats a 24 MB /state partition on first boot (251 s on a
  // reTerminal E1004); replugging restarts the format.
  it("says the board is still formatting rather than asking for a replug", () => {
    const message = bootWaitFailureMessage(
      "FrameOS 1.2.3 (idf v5.4) booting from ota_0\nW (912) SPIFFS: mount failed, -10025. formatting...\n",
    );
    expect(message).toMatch(/still formatting/);
    expect(message).toMatch(/Leave it plugged in/);
    expect(message).not.toMatch(/retry is quick/);
  });

  it("tells a quiet boot to wait before it says to replug", () => {
    const message = bootWaitFailureMessage("ESP-ROM:esp32s3-20210327\nrst:0x1 (POWERON),boot:0x8\n");
    expect(message).toMatch(/console never answered/);
    expect(message.indexOf("leave it plugged in")).toBeLessThan(message.indexOf("unplug"));
  });
});

describe("describeSerialPort", () => {
  it("names a USB-UART bridge and where the console answers on it", () => {
    // Seeed's reTerminal E10xx wires USB-C to a CH340 ("USB Single Serial",
    // WCH vendor id) on UART0 and nothing to the chip's own USB pins; the
    // PhotoPainter 13.3" shows a CH343 next to the JTAG port. The firmware
    // console answers on UART0 too, so the log names the port kind and the
    // baud rate instead of refusing it.
    expect(describeSerialPort({ usbVendorId: 0x1a86 })).toMatch(
      /WCH.*UART0 at 115200 baud/,
    );
    expect(describeSerialPort({ usbVendorId: 0x10c4 })).toMatch(/CP210x/);
  });

  it("recognises the Espressif built-in USB device and ports without USB info", () => {
    expect(describeSerialPort({ usbVendorId: 0x303a })).toMatch(
      /built-in USB-Serial\/JTAG/,
    );
    expect(describeSerialPort({})).toBe("a serial port");
    expect(describeSerialPort(undefined)).toBe("a serial port");
  });
});

describe("Esp32CloudFlasher", () => {
  it("falls back to the manual instructions without WebSerial", () => {
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    expect(screen.getByText(/needs WebSerial/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /connect & flash/i })).toBeNull();
  });

  it("refuses control characters in the WiFi fields before touching the network", async () => {
    mockCloudApi();
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await screen.findByRole("button", { name: /connect & flash/i });

    // jsdom's value sanitization strips CR/LF from text inputs, so the paste
    // that reaches state here is another control character; wifiInputError
    // covers the newline case directly.
    fireEvent.change(screen.getByLabelText("WiFi network"), {
      target: { value: "My\u0007Net" },
    });
    clickFlash();

    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringMatching(/line breaks or control characters/),
    );
    // Only the mount-time release listing probe (for the panel picker) may
    // have fired — validation must run before anything else touches the
    // network.
    expect(
      // But for what the form itself is filled from.
      fetchedUrls().filter((url) => url !== "/api/frames/firmware" && !url.startsWith("/api/store/")),
    ).toHaveLength(0);
  });

  it("requires a frame name before touching the network", async () => {
    mockCloudApi();
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    fireEvent.change(await screen.findByLabelText("Frame hardware"), {
      target: { value: "panel:EPD_7in5_V2" },
    });
    clickFlash();

    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringMatching(/Name the frame/),
    );
    // Only the mount-time release probe may have fired.
    expect(
      // But for what the form itself is filled from.
      fetchedUrls().filter((url) => url !== "/api/frames/firmware" && !url.startsWith("/api/store/")),
    ).toHaveLength(0);
  });

  it("requires a hardware choice — there is no default board any more", async () => {
    // The old default ("XIAO + 7.5\" V2") was a combo nobody actually runs,
    // and silently provisioning any one bundle would misconfigure every
    // other board. The picker starts on a placeholder and flashing refuses
    // until something real is chosen.
    mockCloudApi();
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await screen.findByLabelText("Frame hardware");
    fireEvent.change(screen.getByLabelText("Frame name"), {
      target: { value: "Kitchen" },
    });
    clickFlash();

    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringMatching(/Pick the frame hardware/),
    );
    expect(esptool.calls.writeFlash).not.toHaveBeenCalled();
    expect(fetchedUrls()).not.toContain("/api/frames/claim-tokens");
  });

  it("flashes and provisions using only same-origin requests, quoting WiFi values", async () => {
    mockCloudApi();
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await screen.findByRole("button", { name: /connect & flash/i });

    // The flasher owns its own name field (each enrollment path names its own
    // frame); the value must reach the claim-token mint.
    await fillRequiredFields();
    fireEvent.change(screen.getByLabelText("WiFi network"), {
      target: { value: "My Home WiFi" },
    });
    fireEvent.change(screen.getByLabelText("WiFi password"), {
      target: { value: 'pa ss"word' },
    });
    clickFlash();

    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    // Never GitHub: the release redirect has no CORS headers and the API is
    // rate-limited per IP.
    expect(
      fetchedUrls().filter((url) => /github/.test(url)),
    ).toHaveLength(0);
    expect(fetchedUrls()).toContain("/api/frames/firmware");
    expect(fetchedUrls()).toContain(
      "/api/frames/firmware?platform=esp32-s3-generic",
    );
    expect(esptool.calls.writeFlash).toHaveBeenCalledOnce();
    expect(esptool.calls.disconnects).toBe(1);
    // esptool-js 0.6 takes a Uint8Array. A binary string reaches pako's
    // deflate(), which UTF-8-encodes it — the stub then decompresses more
    // bytes than declared and every attempt fails with status 201
    // (ESP_TOO_MUCH_DATA), writing corrupt data along the way.
    const flashOptions = esptool.calls.writeFlash.mock.calls[0]![0] as {
      compress: boolean;
      fileArray: { address: number; data: unknown }[];
    };
    expect(flashOptions.fileArray).toHaveLength(1);
    expect(flashOptions.fileArray[0]!.address).toBe(0);
    expect(flashOptions.fileArray[0]!.data).toBeInstanceOf(Uint8Array);
    expect(flashOptions.compress).toBe(true);

    // Spaces survive because the value is quoted; the embedded quote is escaped.
    expect(port.writes).toEqual([
      `set cloud_url "${window.location.origin}"`,
      'set claim_token "FRCT_minted"',
      'set panel "EPD_7in5_V2"',
      // The browser's zone rides along: a frame left on UTC shows the wrong
      // time until someone debugs it.
      ...timeZoneWrites(),
      'wifi "My Home WiFi" "pa ss\\"word"',
    ]);
    // The claim token carries the browser's zone: enrollment seeds the
    // frame's time zone from it, so a new frame does not come up on UTC.
    const zone = browserTimeZone();
    const mintCall = fetchMock.mock.calls.find(
      ([input]) => String(input) === "/api/frames/claim-tokens",
    );
    const mintBody = JSON.parse(String(mintCall?.[1]?.body)) as Record<string, unknown>;
    expect(mintBody.timezone).toBe(zone);
    // The claim token is minted once, and only after the flash succeeded.
    const mintCalls = fetchMock.mock.calls.filter(
      ([input]) => String(input) === "/api/frames/claim-tokens",
    );
    expect(mintCalls).toHaveLength(1);
    // The name typed into the flasher's own field rides along with the mint.
    // (Plus the browser's zone, when the runtime reports one: enrollment
    // seeds the frame's time zone from the token.)
    expect(JSON.parse(String(mintCalls[0]![1]?.body))).toEqual({
      name: "Kitchen",
      ...(zone ? { timezone: zone } : {}),
    });
    // Counted as flash.frameos.net counts its runs: the panel and how it
    // went, never the frame's name or the Wi-Fi.
    const counts = flashCounts();
    expect(counts.map((count) => count.event)).toEqual([
      "flasher flash started",
      "flasher flash finished",
    ]);
    expect(counts[0]!.properties).toEqual({
      kind: "setup",
      mode: "enroll",
      panel: "EPD_7in5_V2",
      platform: "esp32-s3-generic",
    });
    expect(counts[1]!.properties).toMatchObject({
      kind: "setup",
      mode: "enroll",
      panel: "EPD_7in5_V2",
      outcome: "done",
      platform: "esp32-s3-generic",
    });
    expect(JSON.stringify(counts)).not.toMatch(/Kitchen|My Home WiFi|pa ss/);
  });

  it("leaves the time zone alone when re-enrolling an existing frame", async () => {
    // A re-flashed board links back to a frame that already has a cloud
    // `timezone` setting, and re-enrollment pushes nothing (rebindEnrollment
    // keeps settings as they are). Writing this browser's zone over serial
    // would put the board on a zone the workspace does not show — and the
    // mint carries no zone either, only the frame binding.
    mockCloudApi();
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/frames/firmware") {
        return Promise.resolve(Response.json(metadataPayload));
      }
      if (url.startsWith("/api/frames/firmware?") && url.endsWith("&signature=1")) {
        return signatureResponse(url, metadataPayload.release);
      }
      if (url.startsWith("/api/frames/firmware?")) {
        return Promise.resolve(
          new Response(firmwareBytes.slice(), {
            headers: { "content-type": "application/octet-stream" },
          }),
        );
      }
      if (url === "/api/frames/claim-tokens") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Promise.resolve(
          Response.json({ claim_token: "FRCT_rebind", frame_id: body.frame_id }),
        );
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });
    const port = createHealthyPort();
    stubSerial(port);
    render(
      <Esp32CloudFlasher
        cloudOrigin={window.location.origin}
        reenrollFrame={{ id: "abc-123", name: "Kitchen" }}
      />,
    );
    // No name field in this mode; only the hardware is asked for.
    expect(screen.queryByLabelText("Frame name")).toBeNull();
    fireEvent.change(await screen.findByLabelText("Frame hardware"), {
      target: { value: "panel:EPD_7in5_V2" },
    });
    fireEvent.click(screen.getByRole("button", { name: /connect & re-enroll/i }));
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    expect(port.writes).toEqual([
      `set cloud_url "${window.location.origin}"`,
      'set claim_token "FRCT_rebind"',
      'set panel "EPD_7in5_V2"',
      "restart",
    ]);
    expect(port.writes.some((line) => line.startsWith("set time_zone"))).toBe(false);
    const mintCall = fetchMock.mock.calls.find(
      ([input]) => String(input) === "/api/frames/claim-tokens",
    );
    expect(JSON.parse(String(mintCall?.[1]?.body))).toEqual({ frame_id: "abc-123" });
    // A frame's board flashed again counts as `relink`, not a new frame.
    expect(flashCounts().map((count) => [count.event, count.properties.mode])).toEqual([
      ["flasher flash started", "relink"],
      ["flasher flash finished", "relink"],
    ]);
  });

  it("hands off to the enrolled frame once it appears in the account", async () => {
    // The fleet is snapshotted before the claim token is minted; whatever
    // frame appears beyond that set is the one this flash enrolled. The
    // first list call is the snapshot (empty), the next is the watcher's
    // poll after "done" — by then the board has enrolled.
    let framesCalls = 0;
    mockCloudApi(undefined, metadataPayload, () => {
      framesCalls += 1;
      return framesCalls === 1
        ? []
        : [
            {
              created_at: "2026-08-02T00:00:00Z",
              id: "abc-123",
              name: "Kitchen",
              status: "pending",
            },
          ];
    });
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields();
    clickFlash();

    const done = await screen.findByTestId("esp32-flash-done", undefined, {
      timeout: 5000,
    });
    const open = await screen.findByTestId("esp32-flash-open-frame", undefined, {
      timeout: 5000,
    });
    // cloudFrameUrl: SPA base path /frames + its own /frames/<id> route.
    expect(open.getAttribute("href")).toBe("/frames/abc-123");
    expect(done.textContent).toContain("Kitchen");
    expect(done.textContent).toContain("waiting for your confirmation");
  });

  it("keeps Done quiet when the fleet snapshot was unavailable", async () => {
    // No snapshot means no way to tell the new frame from the old ones —
    // the panel must not guess (and must not poll forever).
    mockCloudApi(undefined, metadataPayload, () => {
      throw new Error("frames list down");
    });
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields();
    clickFlash();

    const done = await screen.findByTestId("esp32-flash-done", undefined, {
      timeout: 5000,
    });
    expect(done.textContent).toBe("");
    expect(screen.queryByTestId("esp32-flash-open-frame")).toBeNull();
  });

  it("provisions the chosen e-paper panel when the release ships the all-panels firmware", async () => {
    mockCloudApi();
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);

    await fillRequiredFields("panel:EPD_13in3e");
    clickFlash();
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    expect(port.writes).toEqual([
      `set cloud_url "${window.location.origin}"`,
      'set claim_token "FRCT_minted"',
      'set panel "EPD_13in3e"',
      ...timeZoneWrites(),
      "restart",
    ]);
  });

  describe("scenes to start with", () => {
    const scene = (name: string, n: number, more: Record<string, unknown> = {}) => ({
      name,
      sceneId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      category: "clocks",
      id: `scene-${n}`,
      url: `https://scenes.example/s/scene-${n}`,
      ...more,
    });
    const store = {
      templates: [
        scene("Weather", 9, { category: "weather" }), // anybody can publish a "Weather"
        scene("Ticking clock", 1, { needs: ["fast"] }),
        scene("Weather", 2, { category: "weather", authorBadge: "frameos" }),
        scene("Files", 3, { category: "system", needs: ["touch"] }),
        scene("Word clock", 4),
        scene("Nixie clock", 5),
        scene("Windows 98", 6, { category: "desktops" }),
        scene("Video player", 7, { needs: ["video", "linux"] }),
        scene("AI picture", 8, { flags: ["key:openAI"] }),
      ],
    };
    const ids = (...numbers: number[]) => numbers.map((n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
    const mintBody = () =>
      JSON.parse(
        String(fetchMock.mock.calls.find(([url]) => String(url) === "/api/frames/claim-tokens")![1]!.body),
      ) as { scene_ids?: string[]; scene_source_frame_id?: string };
    const flashed = async () => {
      clickFlash();
      await screen.findByText(/Done\. Connect the frame to WiFi/, undefined, { timeout: 4000 });
    };

    it("sends a few to start with, another few for a board that takes taps", async () => {
      stubSerial(createHealthyPort());
      mockCloudApi(undefined, undefined, undefined, undefined, store);
      render(<Esp32CloudFlasher cloudOrigin="https://cloud.example" />);
      await fillRequiredFields("hw:seeed_reterminal_e1002");
      expect((await screen.findByTestId("starter-scenes")).textContent).toContain("Ticking clock, Weather, Word clock.");
      fireEvent.change(screen.getByLabelText("Frame hardware"), { target: { value: "hw:seeed_sensecap_indicator_d1" } });
      expect(screen.getByTestId("starter-scenes").textContent).toContain("Ticking clock, Weather, Files.");
      await flashed();
      // Of the two called Weather, the one by a publisher with a badge.
      expect(mintBody().scene_ids).toEqual(ids(1, 2, 3));
    });

    it("lets them be picked from the store, without what an ESP32 cannot start with", async () => {
      stubSerial(createHealthyPort());
      mockCloudApi(undefined, undefined, undefined, undefined, store);
      render(<Esp32CloudFlasher cloudOrigin="https://cloud.example" />);
      await fillRequiredFields();
      fireEvent.click(await screen.findByRole("button", { name: "Let me pick" }));
      for (const left of ["Windows 98", "Video player", "AI picture"]) {
        expect(screen.queryByText(left)).toBeNull();
      }
      // It starts from the few that were ticked.
      expect(screen.getByTestId("starter-scenes").textContent).toContain("3 of 250 picked");
      fireEvent.click(screen.getByRole("checkbox", { name: /Word clock/ }));
      fireEvent.change(screen.getByLabelText("Search the scenes"), { target: { value: "nixie" } });
      expect(screen.queryByText("Ticking clock")).toBeNull();
      fireEvent.click(screen.getByRole("checkbox", { name: /Nixie clock/ }));
      await flashed();
      expect(mintBody().scene_ids).toEqual(ids(1, 2, 5));
    });

    // The sets flash.frameos.net offers (cloud/docs/flasher.md "The same choice
    // in the cloud"): lists of samples by folder, each looked up in the store
    // by its title.
    const sample = (name: string, title = name, needs: string[] = []) => ({
      name,
      title,
      description: "",
      category: "Clocks & time",
      needs,
      bytes: 1024,
      scenes: 1,
      file: `${name}.json`,
      thumb: null,
      store: false,
    });
    const samples = [
      sample("Clock", "Ticking clock"),
      sample("Weather"),
      sample("Files", "Files", ["touch"]),
      sample("Word clock"),
      sample("Room climate"),
      // A sample the store does not carry is no part of a set here.
      sample("Sun and moon"),
    ];
    const withClimate = { templates: [...store.templates, scene("Room climate", 10)] };
    const pills = () =>
      Array.from(screen.getByRole("group", { name: "Scenes to start with" }).querySelectorAll("button")).map(
        (button) => `${button.textContent}${button.getAttribute("aria-pressed") === "true" ? " *" : ""}`,
      );

    it("offers the flasher's sets, a board's own first and picked", async () => {
      stubSerial(createHealthyPort());
      sampleIndex = { samples };
      mockCloudApi(undefined, undefined, undefined, undefined, withClimate);
      render(<Esp32CloudFlasher cloudOrigin="https://cloud.example" />);
      await fillRequiredFields("hw:seeed_reterminal_sticky");
      await waitFor(() => expect(pills()[0]).toBe("Best for Sticky 5 *"));
      expect(pills()).toEqual([
        "Best for Sticky 5 *",
        "Real Applications 2",
        "A few to start",
        "Interactive LCD scenes 1",
        "E-paper dashboards 2",
        "Everything 5",
        "Let me pick",
        "None",
      ]);
      expect(screen.getByTestId("starter-scenes").textContent).toMatch(
        /work well on the Sticky.*5 scenes from the Scene store/,
      );

      // A board with no set of its own starts on the few, as it did.
      fireEvent.change(screen.getByLabelText("Frame hardware"), { target: { value: "hw:seeed_reterminal_e1002" } });
      expect(pills().slice(0, 2)).toEqual(["Real Applications 1", "A few to start *"]);
      expect(screen.getByTestId("starter-scenes").textContent).toContain("Ticking clock, Weather, Word clock.");
      // A set pressed there is kept; the Sticky's own is not another board's.
      fireEvent.click(screen.getByRole("button", { name: /^Everything/ }));
      expect(pills()).toContain("Everything 5 *");

      fireEvent.change(screen.getByLabelText("Frame hardware"), { target: { value: "hw:seeed_reterminal_sticky" } });
      fireEvent.click(screen.getByRole("button", { name: /^Best for Sticky/ }));
      await flashed();
      // The apps used by hand, then what suits the board, in the set's order.
      expect(mintBody().scene_ids).toEqual(ids(3, 2, 10, 1, 4));
    });

    it("offers only the few while the flasher's samples are not there", async () => {
      stubSerial(createHealthyPort());
      mockCloudApi(undefined, undefined, undefined, undefined, withClimate);
      render(<Esp32CloudFlasher cloudOrigin="https://cloud.example" />);
      await fillRequiredFields("hw:seeed_reterminal_sticky");
      await screen.findByTestId("starter-scenes");
      expect(pills()).toEqual(["A few to start *", "Let me pick", "None"]);
    });

    it("ticks a whole shelf with the box before its name", async () => {
      stubSerial(createHealthyPort());
      mockCloudApi(undefined, undefined, undefined, undefined, store);
      render(<Esp32CloudFlasher cloudOrigin="https://cloud.example" />);
      await fillRequiredFields("hw:seeed_reterminal_e1002");
      fireEvent.click(await screen.findByRole("button", { name: "Let me pick" }));
      // Ticking clock and Word clock of its three are ticked: some.
      const clocks = screen.getByRole<HTMLInputElement>("checkbox", { name: "Clocks & time" });
      expect(clocks.checked).toBe(false);
      expect(clocks.indeterminate).toBe(true);
      fireEvent.click(clocks);
      expect(clocks.checked).toBe(true);
      expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Nixie clock/ }).checked).toBe(true);
      expect(screen.getByTestId("starter-scenes").textContent).toContain("4 of 250 picked");
      fireEvent.click(clocks);
      expect(clocks.indeterminate).toBe(false);
      expect(screen.getByTestId("starter-scenes").textContent).toContain("1 of 250 picked");
      // A search narrows what the box ticks.
      fireEvent.change(screen.getByLabelText("Search the scenes"), { target: { value: "nixie" } });
      fireEvent.click(screen.getByRole("checkbox", { name: "Clocks & time" }));
      await flashed();
      expect(mintBody().scene_ids).toEqual(ids(2, 5));
    });

    it("starts empty when asked to, and leaves it to another frame's scenes when one was chosen", async () => {
      stubSerial(createHealthyPort());
      mockCloudApi(undefined, undefined, undefined, undefined, store);
      const view = render(<Esp32CloudFlasher cloudOrigin="https://cloud.example" />);
      await fillRequiredFields();
      fireEvent.click(await screen.findByRole("button", { name: "None" }));
      await flashed();
      expect(mintBody()).not.toHaveProperty("scene_ids");
      view.unmount();
      fetchMock.mockClear();
      render(<Esp32CloudFlasher cloudOrigin="https://cloud.example" sceneSourceFrameId="frame-1" />);
      await fillRequiredFields();
      expect(screen.queryByTestId("starter-scenes")).toBeNull();
      await flashed();
      expect(mintBody()).toMatchObject({ scene_source_frame_id: "frame-1" });
      expect(mintBody()).not.toHaveProperty("scene_ids");
    });
  });

  it("offers the Samsung EM32DX by name, as a USB stick the board draws for", async () => {
    // docs/usb-disk.md: the board is the USB_DISK panel, told what the
    // display reads, and the new frame starts with the same settings.
    mockCloudApi();
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);

    const picker = await screen.findByLabelText("Frame hardware");
    const usbGroup = picker.querySelector('optgroup[label^="An ESP32-S3 as a USB stick"]');
    expect(Array.from(usbGroup?.querySelectorAll("option") ?? []).map((option) => option.getAttribute("value"))).toEqual([
      "usb:samsung.em32dx_usb",
      "usb:samsung.em32dx_usb_thin",
      "usb:usb.disk",
    ]);
    // The USB disk is no panel on a board's SPI pins.
    expect(picker.querySelector('option[value="panel:USB_DISK"]')).toBeNull();

    await fillRequiredFields("usb:samsung.em32dx_usb");
    expect(screen.queryByLabelText("GPIO pins (optional)")).toBeNull();
    expect(screen.getByText(/Samsung's E-Paper app/)).toBeTruthy();
    expect(screen.queryByText(/FrameOS Cloud draws/)).toBeNull();
    clickFlash();
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    expect(port.writes).toEqual([
      `set cloud_url "${window.location.origin}"`,
      'set claim_token "FRCT_minted"',
      'set panel "USB_DISK"',
      'set usb_folder "SAMSUNG_E-Paper"',
      'set usb_width "1440"',
      'set usb_height "2560"',
      'set usb_inks "spectra6"',
      ...timeZoneWrites(),
      "restart",
    ]);
    const mint = fetchMock.mock.calls.find(([input]) => String(input) === "/api/frames/claim-tokens");
    expect(JSON.parse(String(mint?.[1]?.body)).settings).toEqual({
      usb_folder: "SAMSUNG_E-Paper",
      usb_width: 1440,
      usb_height: 2560,
      usb_inks: "spectra6",
    });
    expect(fetchedUrls()).not.toContain("/api/account/usage");
  });

  it("offers the EM32DX over the network only from a release that knows the display's settings", async () => {
    // docs/usb-disk.md "The display on the network" (2026.12.7): the board
    // stays on the display's USB port for power and hands it the pictures
    // over the network, reads its battery and turns its network standby off.
    // The PIN goes to the board's console alone, never into the claim token.
    mockCloudApi(undefined, { ...metadataPayload, release: "2026.12.7" });
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);

    const picker = await screen.findByLabelText("Frame hardware");
    await waitFor(() =>
      expect(picker.querySelector('option[value="usb:samsung.em32dx_net"]')).not.toBeNull(),
    );
    const usbGroup = picker.querySelector('optgroup[label^="An ESP32-S3 as a USB stick"]');
    expect(Array.from(usbGroup?.querySelectorAll("option") ?? []).map((option) => option.getAttribute("value"))).toEqual([
      "usb:samsung.em32dx_usb",
      "usb:samsung.em32dx_usb_thin",
      "usb:samsung.em32dx_net",
      "usb:samsung.em32dx_net_thin",
      "usb:usb.disk",
    ]);

    await fillRequiredFields("usb:samsung.em32dx_net");
    clickFlash();
    expect((await screen.findByRole("alert")).textContent).toMatch(/display's address and PIN/);
    expect(esptool.calls.main).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Display address"), { target: { value: "192.168.1.50" } });
    fireEvent.change(screen.getByLabelText("Display PIN"), { target: { value: "654321" } });
    clickFlash();
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    expect(port.writes).toEqual([
      `set cloud_url "${window.location.origin}"`,
      'set claim_token "FRCT_minted"',
      'set panel "USB_DISK"',
      'set usb_folder "SAMSUNG_E-Paper"',
      'set usb_width "1440"',
      'set usb_height "2560"',
      'set usb_inks "spectra6"',
      'set picture_via "network"',
      'set emdx_standby "off"',
      'set emdx_host "192.168.1.50"',
      'set emdx_pin "654321"',
      ...timeZoneWrites(),
      "restart",
    ]);
    const mint = fetchMock.mock.calls.find(([input]) => String(input) === "/api/frames/claim-tokens");
    expect(JSON.parse(String(mint?.[1]?.body)).settings).toEqual({
      usb_folder: "SAMSUNG_E-Paper",
      usb_width: 1440,
      usb_height: 2560,
      usb_inks: "spectra6",
      picture_via: "network",
      emdx_standby: "off",
      emdx_host: "192.168.1.50",
    });
    // The log says the PIN was set, never what it is.
    expect(document.body.textContent ?? "").toContain("set emdx_pin (redacted)");
    expect(document.body.textContent ?? "").not.toContain("654321");
  });

  it("has FrameOS Cloud draw the EM32DX thin client, when the plan has room for it", async () => {
    mockCloudApi();
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields("usb:samsung.em32dx_usb_thin");
    expect(screen.getByText(/FrameOS Cloud draws the scenes at the display's whole size/)).toBeTruthy();

    clickFlash();
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    expect(fetchedUrls()).toContain("/api/account/usage");
    expect(fetchedUrls()).toContain("/api/frames/firmware?platform=esp32-s3-generic");
    expect(port.writes).toContain('set render_mode "remote"');
    const mint = fetchMock.mock.calls.find(([input]) => String(input) === "/api/frames/claim-tokens");
    expect(JSON.parse(String(mint?.[1]?.body)).settings).toMatchObject({ render_mode: "remote" });
  });

  it("refuses the EM32DX thin client before flashing when the plan has no room for it", async () => {
    mockCloudApi(undefined, undefined, undefined, { count: 0, max_count: 0 });
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields("usb:samsung.em32dx_usb_thin");

    clickFlash();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/needs a paid plan/);
    expect(esptool.calls.main).not.toHaveBeenCalled();
  });

  it("remembers WiFi credentials in localStorage only when asked to", async () => {
    mockCloudApi();
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields();

    fireEvent.change(screen.getByLabelText("WiFi network"), {
      target: { value: "MyNet" },
    });
    fireEvent.change(screen.getByLabelText("WiFi password"), {
      target: { value: "hunter2" },
    });
    fireEvent.click(screen.getByLabelText(/Remember WiFi credentials/));
    clickFlash();
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    // Shared with the SD image builder: one stored network for the panel.
    expect(localStorage.getItem("frameos-sd-image-wifi")).toBe(
      JSON.stringify({ password: "hunter2", ssid: "MyNet" }),
    );
    localStorage.removeItem("frameos-sd-image-wifi");
  });

  it("provisions a GPIO pin override after the hardware choice, so it wins", async () => {
    mockCloudApi();
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);

    await fillRequiredFields("hw:waveshare_esp32_s3_photopainter");
    fireEvent.change(screen.getByLabelText("GPIO pins (optional)"), {
      target: { value: "rst=1,dc=2,cs=3,cs2=-1,busy=4,sck=5,mosi=6,pwr=-1" },
    });
    clickFlash();
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    const hardwareIndex = port.writes.findIndex((line) => line.startsWith("set hardware"));
    const pinsIndex = port.writes.indexOf('set pins "rst=1,dc=2,cs=3,cs2=-1,busy=4,sck=5,mosi=6,pwr=-1"');
    expect(hardwareIndex).toBeGreaterThanOrEqual(0);
    expect(pinsIndex).toBeGreaterThan(hardwareIndex);
  });

  it("refuses a malformed pin spec before touching the board", async () => {
    mockCloudApi();
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await screen.findByLabelText("Frame hardware");

    fireEvent.change(screen.getByLabelText("GPIO pins (optional)"), {
      target: { value: "rst=banana" },
    });
    clickFlash();

    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringMatching(/comma-separated key=number pairs/),
    );

    expect(pinsSpecError("")).toBeUndefined();
    expect(pinsSpecError("rst=5,cs2=-1")).toBeUndefined();
    expect(pinsSpecError("bogus=5")).toMatch(/Unknown pin/);
    expect(pinsSpecError("rst=99")).toMatch(/between -1/);
    // A classic ESP32's GPIOs end at 39.
    expect(pinsSpecError("busy=39", 39)).toBeUndefined();
    expect(pinsSpecError("busy=40", 39)).toMatch(/between -1 \(not wired\) and 39/);
  });

  it("asks a carrier board which panel it holds and sets it after the board", async () => {
    mockCloudApi();
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);

    await fillRequiredFields("hw:seeed_xiao_ee04");
    fireEvent.change(screen.getByLabelText("Panel on this board"), {
      target: { value: "EPD_7in3e" },
    });
    clickFlash();
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    const hardwareIndex = port.writes.indexOf('set hardware "seeed_xiao_ee04"');
    const panelIndex = port.writes.indexOf('set panel "EPD_7in3e"');
    expect(hardwareIndex).toBeGreaterThanOrEqual(0);
    expect(panelIndex).toBeGreaterThan(hardwareIndex);
  });

  it("offers a 7.5\" V2 board black and white, set after the board", async () => {
    mockCloudApi();
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);

    await fillRequiredFields("hw:trmnl_og_diy_kit");
    // 4 grays, the board's own, is what it starts on.
    expect((screen.getByLabelText("Panel on this board") as HTMLSelectElement).value).toBe("");
    fireEvent.change(screen.getByLabelText("Panel on this board"), {
      target: { value: "EPD_7in5_V2" },
    });
    clickFlash();
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    const hardwareIndex = port.writes.indexOf('set hardware "trmnl_og_diy_kit"');
    expect(hardwareIndex).toBeGreaterThanOrEqual(0);
    expect(port.writes.indexOf('set panel "EPD_7in5_V2"')).toBeGreaterThan(hardwareIndex);
  });

  it("does not ask an integrated board which panel it holds", async () => {
    mockCloudApi();
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);

    await fillRequiredFields("hw:seeed_xiao_ee02");
    expect(screen.queryByLabelText("Panel on this board")).toBeNull();
  });

  it("provisions integrated boards as hardware bundles, not bare panels", async () => {
    // A PhotoPainter needs its PMIC handling, EPD wiring, buttons and SD
    // pins — `set hardware` makes the firmware apply the whole bundle.
    mockCloudApi();
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);

    await fillRequiredFields("hw:waveshare_esp32_s3_photopainter");
    clickFlash();
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    expect(port.writes).toContain('set hardware "waveshare_esp32_s3_photopainter"');
    expect(port.writes.some((line) => line.startsWith("set panel"))).toBe(false);
  });

  it("lists every hardware bundle, the ESP32-C3 boards apart", async () => {
    // Mirrors the S3 subset of EMBEDDED_HARDWARE_PRESETS in
    // backend/app/tasks/embedded_firmware.py (and the preset table in
    // fos_console.c) — a preset missing here cannot be provisioned from the
    // browser at all. The C3 boards are thin clients the cloud draws for
    // (docs/cloud-frames.md "Hardware the cloud renders for"), in a group of
    // their own that says so.
    mockCloudApi();
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);

    const picker = await screen.findByLabelText("Frame hardware");
    const values = Array.from(picker.querySelectorAll("option")).map(
      (option) => option.getAttribute("value"),
    );
    expect(values).toEqual(
      expect.arrayContaining([
        "hw:waveshare_esp32_s3_photopainter",
        "hw:waveshare_esp32_s3_epaper_13_3e6",
        "hw:trmnl_og_diy_kit",
        "hw:trmnl_4in26_diy_kit",
        "hw:seeed_reterminal_sticky",
        "hw:seeed_sensecap_indicator_d1",
        "hw:guition_esp32_4848s040",
        "hw:sunton_esp32_8048s070",
        "hw:waveshare_esp32_s3_touch_amoled_1_75",
        "hw:waveshare_esp32_s3_touch_amoled_2_06",
        "hw:waveshare_esp32_s3_rlcd_4_2",
        "hw:elecrow_crowpanel_watch_2in01",
        "hw:elecrow_crowpanel_advance_7",
        "hw:elecrow_crowpanel_advance_2in8",
        "hw:elecrow_crowpanel_rotary_1in46",
        "hw:seeed_reterminal_e1001",
        "hw:seeed_reterminal_e1002",
        "hw:seeed_reterminal_e1003",
        "hw:seeed_reterminal_e1004",
        "hw:gooddisplay_esp32_133c02",
        "hw:seeed_xiao_ee02",
        "hw:seeed_xiao_ee02_7in09",
        "hw:seeed_xiao_ee03",
        "hw:seeed_xiao_ee04",
        "hw:seeed_xiao_ee05",
        "hw:elecrow_crowpanel_5in79",
        "hw:elecrow_crowpanel_epd_4in2",
        "hw:xteink_x4_pro",
        "hw:espressif_esp_mosaico",
      ]),
    );
    const c3Group = picker.querySelector('optgroup[label^="ESP32-C3 boards"]');
    expect(
      Array.from(c3Group?.querySelectorAll("option") ?? []).map((option) => option.getAttribute("value")),
    ).toEqual([
      "hw:trmnl_og",
      "hw:trmnl_bwry",
      "hw:xteink_x4",
      "hw:picpak",
      "hw:seeed_xiao_epaper_7in5",
      "hw:esp32_c3_042_oled",
    ]);
  });

  it("flashes an ESP32-C3 board with the C3 image when the plan has room for it", async () => {
    mockCloudApi();
    esptool.calls.chipName = "ESP32-C3";
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields("hw:trmnl_og");
    expect(screen.getByText(/FrameOS Cloud draws them/)).toBeTruthy();

    clickFlash();
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    expect(fetchedUrls()).toContain("/api/account/usage");
    expect(fetchedUrls()).toContain("/api/frames/firmware?platform=esp32-c3-generic");
    expect(port.writes).toContain('set hardware "trmnl_og"');
  });

  it("offers a classic ESP32 only the panels whose picture fits beside its Wi-Fi", async () => {
    mockCloudApi();
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);

    const picker = await screen.findByLabelText("Frame hardware");
    const classicGroup = picker.querySelector('optgroup[label^="Classic ESP32"]');
    const classic = Array.from(classicGroup?.querySelectorAll("option") ?? []).map((option) =>
      option.getAttribute("value"),
    );
    // The 7.5" B's two planes are 96,000 bytes, the most it holds; a 4-bit
    // color panel or the 7.5" HD B is more.
    expect(classic).toContain("classic:EPD_7in5b_V2");
    expect(classic).toContain("classic:EPD_7in5_V2");
    expect(classic).not.toContain("classic:EPD_7in3e");
    expect(classic).not.toContain("classic:EPD_7in5b_HD");
    expect(classic).not.toContain("classic:EPD_13in3e");
  });

  it("flashes a classic ESP32 with its own image, drawn by the cloud, on its own pins", async () => {
    mockCloudApi();
    esptool.calls.chipName = "ESP32";
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields("classic:EPD_7in5b_V2");
    expect(screen.getByText(/A classic ESP32 has too little memory/)).toBeTruthy();
    expect(screen.getByLabelText("GPIO pins (optional)").getAttribute("placeholder")).toMatch(/rst=16,dc=19,cs=5/);

    clickFlash();
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    expect(fetchedUrls()).toContain("/api/account/usage");
    expect(fetchedUrls()).toContain("/api/frames/firmware?platform=esp32-generic");
    expect(port.writes).toContain('set panel "EPD_7in5b_V2"');
    expect(port.writes.some((line) => line.startsWith("set hardware"))).toBe(false);
  });

  it("refuses an ESP32-S3 board picked as a classic ESP32 before writing", async () => {
    mockCloudApi();
    esptool.calls.chipName = "ESP32-S3";
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields("classic:EPD_7in5_V2");

    clickFlash();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/ESP32-S3/);
    expect(esptool.calls.writeFlash).not.toHaveBeenCalled();
  });

  it("refuses an ESP32-C3 board before flashing when the plan has no room for it", async () => {
    // Enrollment would refuse it only after the flash (enroll/route.ts
    // assertCloudRenderedQuota), and the board drops its code on a 4xx.
    mockCloudApi(undefined, undefined, undefined, { count: 0, max_count: 0 });
    esptool.calls.chipName = "ESP32-C3";
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields("hw:xteink_x4");

    clickFlash();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/needs a paid plan/);
    expect(alert.querySelector("a")?.getAttribute("href")).toBe("/account/usage");
    expect(esptool.calls.main).not.toHaveBeenCalled();
    expect(fetchedUrls()).not.toContain("/api/frames/claim-tokens");
  });

  it("asks nothing of the plan for an ESP32-S3 board", async () => {
    mockCloudApi();
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields("hw:seeed_reterminal_e1001");
    expect(screen.queryByText(/FrameOS Cloud draws them/)).toBeNull();

    clickFlash();
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    expect(fetchedUrls()).not.toContain("/api/account/usage");
  });


  it("hides the panel picker for releases without the all-panels firmware", async () => {
    // Old single-panel firmware hard-fails display init on any other panel,
    // so offering a choice there would brick the render loop.
    mockCloudApi(undefined, legacyMetadataPayload);
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await screen.findByRole("button", { name: /connect & flash/i });

    expect(screen.queryByLabelText("Frame hardware")).toBeNull();
    // Only the name is required here — there is no hardware picker to choose
    // from on a legacy release.
    fireEvent.change(screen.getByLabelText("Frame name"), {
      target: { value: "Kitchen" },
    });
    clickFlash();
    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });
    expect(fetchedUrls()).toContain(
      "/api/frames/firmware?platform=esp32-s3-epd7in5v2",
    );
    expect(port.writes.some((line) => line.startsWith("set panel"))).toBe(false);
  });

  it("restarts the board when no WiFi is given, without waiting for output it never prints", async () => {
    mockCloudApi();
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields();

    clickFlash();

    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });
    expect(port.writes.at(-1)).toBe("restart");
  });

  it("does not burn a single-use claim token when the firmware download fails", async () => {
    mockCloudApi(() =>
      Promise.resolve(
        Response.json({ error: "firmware_download_failed" }, { status: 502 }),
      ),
    );
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields();

    clickFlash();

    // A 502 from the firmware pipe means GitHub (the release host) is down —
    // the message says so instead of a bare status code.
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringMatching(/GitHub seems to be having trouble.*HTTP 502/),
    );
    expect(fetchedUrls()).not.toContain("/api/frames/claim-tokens");
    expect(screen.queryByTestId("esp32-flash-done")).toBeNull();
  });

  it("flashes and provisions through a USB-UART bridge port", async () => {
    // Seeed's reTerminal E1001/E1002 expose only a CH340 ("USB Single
    // Serial", WCH vendor id) on UART0 — the chip's own USB-Serial/JTAG
    // port is not wired. The firmware console answers on UART0 as well, so
    // the bridge port must flash and provision like any other; refusing it
    // (as the flasher once did) left those boards with no way in at all.
    mockCloudApi();
    const port = createHealthyPort();
    (port as FakePort & { getInfo(): { usbVendorId: number } }).getInfo = () => ({
      usbVendorId: 0x1a86,
    });
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields();

    clickFlash();

    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });
    expect(esptool.calls.writeFlash).toHaveBeenCalled();
    expect(fetchedUrls()).toContain("/api/frames/claim-tokens");
    expect(port.writes.join("")).toContain("set claim_token");
    expect(screen.getByText(/WCH.*UART0 at 115200 baud/)).toBeTruthy();
  });

  it("fails loudly when the flashed firmware never shows a console prompt", async () => {
    mockCloudApi();
    // Device never speaks: the stream ends without a prompt. The boot wait
    // must give up on the closed stream at once rather than probing it for
    // its whole 90 s budget (this test's 5 s cap is the regression check).
    stubSerial(
      createPort({
        onOpen: (_port, controls) => {
          controls.endStream();
        },
      }),
    );
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields();

    clickFlash();

    expect(
      await screen.findByRole("alert", undefined, { timeout: 5000 }),
    ).toHaveProperty(
      "textContent",
      expect.stringMatching(/Nothing came back on this serial port/),
    );
    expect(screen.queryByTestId("esp32-flash-done")).toBeNull();
  });

  it("refuses to write an S3 image onto a classic ESP32", async () => {
    // The image used to follow the hardware picker alone: a classic ESP32
    // took the S3 image, "flashed" fine, and boot-looped in its ROM for good.
    mockCloudApi();
    esptool.calls.chipName = "ESP32";
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields();

    clickFlash();

    const alert = await screen.findByRole("alert", undefined, { timeout: 5000 });
    expect(alert.textContent).toMatch(/a classic ESP32.*built for the ESP32-S3/);
    // Not a link problem: no slower retry, nothing written, no code spent.
    expect(esptool.calls.main).toHaveBeenCalledOnce();
    expect(esptool.calls.writeFlash).not.toHaveBeenCalled();
    expect(fetchedUrls()).not.toContain("/api/frames/claim-tokens");
  });

  it("flashes the image built for the board's flash layout when the release has it", async () => {
    // A 16 MB XIAO (flash id third byte 0x18): the release since #442 carries
    // esp32-s3-16mb, whose partition table uses the whole chip, and the board
    // later asks the OTA manifest for that same layout — so this pick is for
    // good. The download happens after the board has answered, not before.
    mockCloudApi(undefined, {
      ...metadataPayload,
      assets: [
        ...metadataPayload.assets,
        { name: "frameos-1.2.3-esp32-s3-16mb.bin", platform: "esp32-s3-16mb", size: firmwareBytes.length },
      ],
    });
    esptool.calls.flashId = 0x1840c8;
    const port = createHealthyPort();
    stubSerial(port);
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await screen.findByRole("button", { name: /connect & flash/i });
    await fillRequiredFields();
    clickFlash();

    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });

    expect(fetchedUrls()).toContain("/api/frames/firmware?platform=esp32-s3-16mb");
    expect(fetchedUrls()).not.toContain("/api/frames/firmware?platform=esp32-s3-generic");
    expect(esptool.calls.writeFlash).toHaveBeenCalledOnce();
  });

  it("keeps the generic image for the generic layout, an unreadable size, or a release without the match", () => {
    const assets = [
      { name: "a", platform: "esp32-s3-generic", size: 1 },
      { name: "b", platform: "esp32-s3-16mb", size: 1 },
      { name: "c", platform: "esp32-c3-generic", size: 1 },
    ];
    expect(layoutMatchedPlatform("esp32-s3-generic", "8MB", assets)).toBe("esp32-s3-generic");
    expect(layoutMatchedPlatform("esp32-s3-generic", "16MB", assets)).toBe("esp32-s3-16mb");
    expect(layoutMatchedPlatform("esp32-s3-generic", "32MB", assets)).toBe("esp32-s3-generic");
    expect(layoutMatchedPlatform("esp32-s3-generic", null, assets)).toBe("esp32-s3-generic");
    expect(layoutMatchedPlatform("esp32-s3-generic", "2MB", assets)).toBe("esp32-s3-generic");
    expect(layoutMatchedPlatform("esp32-c3-generic", "4MB", assets)).toBe("esp32-c3-generic");
    expect(layoutMatchedPlatform("esp32-c3-generic", "16MB", assets)).toBe("esp32-c3-generic");
  });

  it("recovers from a flash that drops part-way by retrying slower", async () => {
    // Writing 3 MB over USB serial fails mid-way on a marginal cable or hub
    // ("Failed to write compressed data to flash after seq N"). The firmware is
    // fine, so a single hiccup must not end the install.
    mockCloudApi();
    esptool.calls.writeFlash.mockRejectedValueOnce(new Error("flash write failed"));
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields();

    clickFlash();

    await screen.findByTestId("esp32-flash-done", undefined, { timeout: 5000 });
    expect(esptool.calls.writeFlash).toHaveBeenCalledTimes(2);
    // One disconnect per attempt: the retry has to reopen the same port.
    expect(esptool.calls.disconnects).toBe(2);
  });

  it("gives up with something actionable when every attempt fails", async () => {
    mockCloudApi();
    esptool.calls.writeFlash.mockRejectedValue(new Error("flash write failed"));
    stubSerial(createHealthyPort());
    render(<Esp32CloudFlasher cloudOrigin={window.location.origin} />);
    await fillRequiredFields();

    clickFlash();

    const alert = await screen.findByRole("alert", undefined, { timeout: 5000 });
    expect(alert).toHaveProperty(
      "textContent",
      expect.stringMatching(/flash write failed/),
    );
    // "It failed" is useless on its own — the causes are physical.
    expect(alert.textContent).toMatch(/USB cable/);
    // The port went back to the browser after every attempt, so a manual retry
    // can reopen it. Two attempts, both compressed: esptool-js 0.6 has no
    // uncompressed write path ("Yet to handle Non Compressed writes").
    expect(esptool.calls.disconnects).toBe(2);
    // Nothing enrolled: claim codes are single-use, so a failed flash must not
    // spend one.
    expect(fetchedUrls()).not.toContain("/api/frames/claim-tokens");
  });
});
