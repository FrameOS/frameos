// @vitest-environment jsdom
//
// A Raspberry Pi Pico W / Pico 2 W (a Pimoroni Inky Frame) added to FrameOS
// Cloud: the release's signed .uf2 saved as a file, then the board linked over
// its USB console. The component lives in cloud-frontend/, which has no test
// runner, so it is tested from auth-web's vitest across the package boundary
// (see the other shared-spa tests).
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  linkPicoOverUsb,
  picoBoards,
  PicoCloudSetup,
  picoConsoleTiming,
  picoRoomError,
  picoUsbAnswer,
} from "../../../../../../cloud-frontend/src/components/PicoCloudSetup";
import { resetReleaseListingCacheForTests } from "../../../../../../cloud-frontend/src/lib/release-lookup";
import { overrideReleaseSigningKeyForTests } from "../../../../../../frontend/src/utils/releaseSigning";
import { testSigningKey } from "./fixtures/releaseSigning";

const downloadBlobMock = vi.hoisted(() => vi.fn<(blob: Blob, fileName: string) => void>());
vi.mock("../../../../../../frontend/src/utils/objectUrl", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, downloadBlob: downloadBlobMock };
});

const fetchMock = vi.fn<typeof fetch>();
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const firmwareBytes = new Uint8Array([0x55, 0x46, 0x32, 0x0a, 1, 2, 3, 4]);
const signingKey = testSigningKey();
const CLOUD = "https://cloud.example";

const listing = {
  assets: [
    { format: "bin", name: "frameos-1.2.3-esp32-s3-generic.bin", platform: "esp32-s3-generic", size: 1024 },
    { format: "uf2", name: "frameos-1.2.3-pico-w.uf2", platform: "pico-w", size: 900 * 1024 },
    { format: "uf2", name: "frameos-1.2.3-pico-2w.uf2", platform: "pico-2w", size: 950 * 1024 },
  ],
  release: "v1.2.3",
};

interface FakePico {
  close(): Promise<void>;
  closes: number;
  /** Every line the page sent, empty probe lines left out. */
  lines: string[];
  open(options: { baudRate: number }): Promise<void>;
  opens: number;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
}

interface PicoOptions {
  // What `usb_api status` says. null: the board says nothing at all.
  status?: Record<string, unknown> | null;
  // An answer of the test's own for a line, else the firmware's.
  answer?: (line: string, say: (text: string) => void) => boolean;
}

function picoStatus(overrides: Record<string, unknown> = {}) {
  return {
    app: "frameos-pico",
    version: "1.2.3",
    board: { target: "pico-w", module: "Raspberry Pi Pico W", display: "none" },
    wifi: { state: 0, ip: "" },
    cloud: { state: "none", url: "", frameId: "", wsConnected: false, error: "" },
    config: { hardwarePreset: "", panel: "", backendUrl: "", wifiSsid: "" },
    ...overrides,
  };
}

// A Pico's console as pk_console.c answers the framed dialect: nothing for an
// empty line, one framed answer for each `usb_api` command, lines ending CRLF.
function createPico(options: PicoOptions = {}): FakePico {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const say = (text: string) => controller?.enqueue(encoder.encode(text.replace(/\n/g, "\r\n")));
  const status = options.status === undefined ? picoStatus() : options.status;
  const port: FakePico = {
    close: () => {
      port.closes += 1;
      return Promise.resolve();
    },
    closes: 0,
    lines: [],
    open: () => {
      port.opens += 1;
      port.readable = new ReadableStream<Uint8Array>({
        start(streamController) {
          controller = streamController;
        },
      });
      port.writable = new WritableStream<Uint8Array>({
        write(chunk) {
          const line = decoder.decode(chunk).trim();
          if (!line) {
            return;
          }
          port.lines.push(line);
          if (status === null || options.answer?.(line, say)) {
            return;
          }
          const [, name = ""] = line.split(" ");
          if (name === "status") {
            const json = JSON.stringify(status);
            say(`__FRAMEOS_USB_BEGIN__ status ${json.length} text\n${json}\n__FRAMEOS_USB_END__ status\n`);
          } else {
            say(`__FRAMEOS_USB_OK__ ${name}\n`);
          }
        },
      });
      return Promise.resolve();
    },
    opens: 0,
    readable: null,
    writable: null,
  };
  return port;
}

function stubSerial(port: FakePico) {
  const requestPort = vi.fn(() => Promise.resolve(port));
  Object.defineProperty(navigator, "serial", { configurable: true, value: { requestPort } });
  return requestPort;
}

interface CloudOptions {
  cloudRendered?: { count: number; max_count: number };
  frames?: () => unknown[];
  listing?: unknown;
  mint?: () => Response;
  // The name the release signature says it signed.
  signedAs?: (platform: string) => string;
}

function mockCloud(options: CloudOptions = {}) {
  fetchMock.mockImplementation((input) => {
    const url = String(input);
    if (url === "/api/frames/firmware") {
      return Promise.resolve(
        options.listing === null ? new Response(null, { status: 503 }) : Response.json(options.listing ?? listing),
      );
    }
    if (url.startsWith("/api/frames/firmware?")) {
      const platform = new URL(url, "http://x").searchParams.get("platform") ?? "";
      if (url.endsWith("&signature=1")) {
        const signedAs = options.signedAs?.(platform) ?? `frameos-1.2.3-${platform}.uf2`;
        return Promise.resolve(new Response(signingKey.minisigFor(firmwareBytes, { signedAs })));
      }
      return Promise.resolve(
        new Response(firmwareBytes.slice(), {
          headers: {
            "content-disposition": `attachment; filename="frameos-1.2.3-${platform}.uf2"`,
            "content-type": "application/octet-stream",
            "x-frameos-release": "v1.2.3",
          },
        }),
      );
    }
    if (url === "/api/frames/claim-tokens") {
      return Promise.resolve(options.mint?.() ?? Response.json({ claim_token: "FRCT_minted" }));
    }
    if (url === "/api/frames") {
      return Promise.resolve(Response.json({ frames: options.frames?.() ?? [] }));
    }
    if (url === "/api/account/usage") {
      return Promise.resolve(
        Response.json({ usage: { cloud_rendered_frames: options.cloudRendered ?? { count: 0, max_count: 1 } } }),
      );
    }
    if (url === "/api/store/1.2.3/repository.json") {
      return Promise.resolve(new Response(null, { status: 503 }));
    }
    return Promise.reject(new Error(`unexpected fetch: ${url}`));
  });
}

function fetched(url: string) {
  return fetchMock.mock.calls.filter(([input]) => String(input) === url);
}

function mintBody() {
  return JSON.parse(String(fetched("/api/frames/claim-tokens")[0]?.[1]?.body)) as Record<string, unknown>;
}

function fill({ board = "pimoroni_inky_frame_7_3", name = "Hallway" }: { board?: string; name?: string } = {}) {
  if (name) {
    fireEvent.change(screen.getByLabelText("Frame name"), { target: { value: name } });
  }
  if (board) {
    fireEvent.change(screen.getByLabelText("Inky Frame board"), { target: { value: board } });
  }
}

function clickLink() {
  fireEvent.click(screen.getByRole("button", { name: /connect & link/i }));
}

const realTiming = { ...picoConsoleTiming };

beforeEach(() => {
  resetReleaseListingCacheForTests();
  vi.stubGlobal("fetch", fetchMock);
  overrideReleaseSigningKeyForTests(signingKey.publicKeyBase64);
  window.localStorage.clear();
  // A board that never answers is waited for in tests' time, not a refresh's.
  Object.assign(picoConsoleTiming, {
    busyRetryMs: 5,
    commandMs: 400,
    probeMs: 60,
    probes: 2,
    restartAckMs: 100,
    slowAfterMs: 50,
  });
});

afterEach(() => {
  cleanup();
  Object.assign(picoConsoleTiming, realTiming);
  overrideReleaseSigningKeyForTests(undefined);
  fetchMock.mockReset();
  downloadBlobMock.mockReset();
  vi.unstubAllGlobals();
  delete (navigator as { serial?: unknown }).serial;
});

describe("picoBoards", () => {
  // The list is the hardware presets' (esp32Hardware.ts), never one of this
  // page's own: every row is an Inky Frame on one of the two Picos.
  it("is the Pico presets, each with the platform its firmware file is built for", () => {
    expect(picoBoards.length).toBeGreaterThanOrEqual(5);
    for (const board of picoBoards) {
      expect(board.key).toMatch(/^pimoroni_inky_frame_/);
      expect(["pico-w", "pico-2w"]).toContain(board.platform);
      expect(board.label).toMatch(/Inky Frame/);
    }
    expect(picoBoards.find((board) => board.key === "pimoroni_inky_frame_7_3")?.platform).toBe("pico-w");
    expect(picoBoards.find((board) => board.key === "pimoroni_inky_frame_7_3_pico2")?.platform).toBe("pico-2w");
  });
});

describe("picoUsbAnswer", () => {
  it("reads the one framed answer a command gets", () => {
    expect(picoUsbAnswer("set", "__FRAMEOS_USB_OK__ set\r\n")).toEqual({ ok: true });
    expect(picoUsbAnswer("set", "__FRAMEOS_USB_ERROR__ set ESP_ERR_INVALID_ARG not a URL\r\n")).toEqual({
      ok: false,
      code: "ESP_ERR_INVALID_ARG",
      message: "not a URL",
    });
    expect(
      picoUsbAnswer("status", '__FRAMEOS_USB_BEGIN__ status 9 text\r\n{"a": 1}\r\n__FRAMEOS_USB_END__ status\r\n'),
    ).toEqual({ ok: true, text: '{"a": 1}' });
  });

  it("waits for whole lines, and for a payload's end", () => {
    expect(picoUsbAnswer("set", "__FRAMEOS_USB_OK__ se")).toBeNull();
    expect(picoUsbAnswer("set", "__FRAMEOS_USB_OK__ set")).toBeNull();
    expect(picoUsbAnswer("status", '__FRAMEOS_USB_BEGIN__ status 9 text\r\n{"a": 1}\r\n')).toBeNull();
  });

  it("is not fooled by another command's answer or the board's own log lines", () => {
    expect(picoUsbAnswer("set", "wifi: joined\r\n__FRAMEOS_USB_OK__ status\r\n")).toBeNull();
    expect(picoUsbAnswer("set", "wifi: joined\r\n__FRAMEOS_USB_OK__ set\r\n")).toEqual({ ok: true });
  });

  it("hears the console itself refuse a command it has no room to queue", () => {
    expect(picoUsbAnswer("set", "__FRAMEOS_USB_ERROR__ usb_api ESP_ERR_INVALID_STATE busy, try again\r\n")).toEqual({
      ok: false,
      code: "ESP_ERR_INVALID_STATE",
      message: "busy, try again",
    });
  });
});

describe("picoRoomError", () => {
  it("says a Pico is drawn by the cloud when the plan has no room for one", () => {
    expect(picoRoomError({ cloud_rendered_frames: { count: 0, max_count: 0 } })).toMatch(/A Pico needs a paid plan/);
    expect(picoRoomError({ cloud_rendered_frames: { count: 2, max_count: 2 } })).toMatch(
      /has 2 frames drawn by FrameOS Cloud, and all of them are in use/,
    );
    expect(picoRoomError({ cloud_rendered_frames: { count: 2, max_count: 2 } })).toMatch(/Nothing was sent to the board/);
  });

  it("refuses nothing when there is room or the usage could not be read", () => {
    expect(picoRoomError({ cloud_rendered_frames: { count: 1, max_count: 2 } })).toBeUndefined();
    expect(picoRoomError(null)).toBeUndefined();
  });
});

describe("linkPicoOverUsb", () => {
  const plan = (more: Partial<Parameters<typeof linkPicoOverUsb>[1]> = {}) => ({
    cloudUrl: CLOUD,
    hardware: "pimoroni_inky_frame_7_3",
    mint: () => Promise.resolve("FRCT_minted"),
    platform: "pico-w",
    ...more,
  });

  it("asks again when the console had no room, and waits out a board that is drawing", async () => {
    let refusals = 2;
    const port = createPico({
      answer: (line, say) => {
        if (line.startsWith("usb_api set backend") && refusals > 0) {
          refusals -= 1;
          say("__FRAMEOS_USB_ERROR__ usb_api ESP_ERR_INVALID_STATE busy, try again\n");
          return true;
        }
        if (line.startsWith("usb_api set cloud_url")) {
          // Queued behind a render pass: its one answer comes when it has run.
          setTimeout(() => say("__FRAMEOS_USB_OK__ set\n"), 120);
          return true;
        }
        return false;
      },
    });
    const log: string[] = [];

    await linkPicoOverUsb(port, plan(), (line) => log.push(line));

    expect(port.lines.filter((line) => line.startsWith("usb_api set backend"))).toHaveLength(3);
    expect(log.some((line) => /busy drawing/.test(line))).toBe(true);
    expect(port.lines.at(-1)).toBe("usb_api restart");
    expect(port.closes).toBe(1);
  });

  it("gives up on a command the board never answers, and says the board is not linked", async () => {
    const port = createPico({ answer: (line) => line.startsWith("usb_api set claim_token") });

    await expect(linkPicoOverUsb(port, plan(), () => undefined)).rejects.toThrow(
      /never answered `set claim_token \(redacted\)`, so it is not linked/,
    );
    expect(port.lines.some((line) => line === "usb_api restart")).toBe(false);
    expect(port.closes).toBe(1);
  });

  it("makes no claim code for a board it then refuses", async () => {
    const mint = vi.fn(() => Promise.resolve("FRCT_minted"));
    const port = createPico({ status: picoStatus({ board: { target: "esp32-s3", display: "none" } }) });

    await expect(linkPicoOverUsb(port, plan({ mint }), () => undefined)).rejects.toThrow(/not a Pico/);
    expect(mint).not.toHaveBeenCalled();
    expect(port.lines).toEqual(["usb_api status"]);
  });
});

describe("PicoCloudSetup", () => {
  describe("step 1: the firmware file", () => {
    it("offers both boards' files until a board is picked, then that board's alone", async () => {
      mockCloud();
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);

      expect(await screen.findByRole("button", { name: /Download for a Pico W \(\.uf2\)/ })).toBeDefined();
      expect(screen.getByRole("button", { name: /Download for a Pico 2 W \(\.uf2\)/ })).toBeDefined();
      expect(screen.getByTestId("pico-firmware-step").textContent).toContain("RPI-RP2 or RP2350");

      fill({ board: "pimoroni_inky_frame_7_3_pico2", name: "" });

      expect(screen.getByRole("button", { name: "Download firmware (.uf2)" })).toBeDefined();
      expect(screen.queryByRole("button", { name: /Download for a Pico W/ })).toBeNull();
      const step = screen.getByTestId("pico-firmware-step").textContent ?? "";
      expect(step).toContain("frameos-1.2.3-pico-2w.uf2");
      expect(step).toContain("A drive named RP2350 appears");
      expect(step).not.toContain("RPI-RP2");
    });

    it("saves the file only once it checks out against the release signature", async () => {
      mockCloud();
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill({ name: "" });

      fireEvent.click(await screen.findByRole("button", { name: "Download firmware (.uf2)" }));

      expect((await screen.findByText(/Saved frameos-1\.2\.3-pico-w\.uf2/)).textContent).toMatch(
        /checked against the FrameOS release signature\. Copy it onto the RPI-RP2 drive\./,
      );
      expect(fetched("/api/frames/firmware?platform=pico-w")).toHaveLength(1);
      expect(fetched("/api/frames/firmware?platform=pico-w&signature=1")).toHaveLength(1);
      expect(downloadBlobMock).toHaveBeenCalledTimes(1);
      const [blob, fileName] = downloadBlobMock.mock.calls[0]!;
      expect(fileName).toBe("frameos-1.2.3-pico-w.uf2");
      expect(blob.size).toBe(firmwareBytes.length);
    });

    it("saves nothing a signature does not cover: another board's, or an ESP32's image", async () => {
      // The signature is real, but for the other Pico's file.
      mockCloud({ signedAs: () => "frameos-1.2.3-pico-2w.uf2" });
      const view = render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill({ name: "" });
      fireEvent.click(await screen.findByRole("button", { name: "Download firmware (.uf2)" }));
      expect((await screen.findByRole("alert")).textContent).toMatch(/signature|signed/i);
      expect(downloadBlobMock).not.toHaveBeenCalled();
      view.unmount();

      // A Pico's file is signed as a .uf2, never as a .bin.
      resetReleaseListingCacheForTests();
      mockCloud({ signedAs: (platform) => `frameos-1.2.3-${platform}.bin` });
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill({ name: "" });
      fireEvent.click(await screen.findByRole("button", { name: "Download firmware (.uf2)" }));
      await screen.findByRole("alert");
      expect(downloadBlobMock).not.toHaveBeenCalled();
    });

    it("points at the releases page when the release has no Pico file, or cannot be read", async () => {
      mockCloud({ listing: { assets: [listing.assets[0]], release: "v1.0.0" } });
      const view = render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      expect((await screen.findByText(/does not publish a Pico firmware file yet/)).textContent).toContain(
        "FrameOS 1.0.0",
      );
      expect(screen.queryByRole("button", { name: /download/i })).toBeNull();
      view.unmount();

      resetReleaseListingCacheForTests();
      mockCloud({ listing: null });
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      expect(await screen.findByText(/Could not look up the latest FrameOS release/)).toBeDefined();
      expect(screen.getByRole("link", { name: "GitHub releases page" }).getAttribute("href")).toBe(
        "https://github.com/FrameOS/frameos/releases/latest",
      );
    });
  });

  describe("step 2: linking over USB", () => {
    it("says what the browser lacks without WebSerial, and still offers the file", async () => {
      mockCloud();
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      expect(screen.getByText(/needs WebSerial/)).toBeDefined();
      expect(screen.queryByRole("button", { name: /connect & link/i })).toBeNull();
      expect(await screen.findByRole("button", { name: /Download for a Pico W/ })).toBeDefined();
    });

    it("remembers WiFi credentials in this browser only when asked to", async () => {
      // One stored network for the panel, shared with the SD image builder
      // and the ESP32 flasher (lib/remembered-wifi.ts).
      const key = "frameos-sd-image-wifi";
      try {
        mockCloud();
        stubSerial(createPico());
        const first = render(<PicoCloudSetup cloudOrigin={CLOUD} />);
        fill();
        fireEvent.change(screen.getByLabelText("WiFi network"), { target: { value: "MyNet" } });
        fireEvent.change(screen.getByLabelText("WiFi password"), { target: { value: "hunter2" } });
        fireEvent.click(screen.getByLabelText(/Remember WiFi credentials/));
        // Kept when the board is linked, not as it is typed.
        expect(localStorage.getItem(key)).toBeNull();
        clickLink();
        await screen.findByTestId("pico-setup-done", undefined, { timeout: 4000 });
        expect(localStorage.getItem(key)).toBe(JSON.stringify({ password: "hunter2", ssid: "MyNet" }));
        first.unmount();

        // The next visit is filled in and ticked, and unticking forgets it at once.
        stubSerial(createPico());
        render(<PicoCloudSetup cloudOrigin={CLOUD} />);
        expect((screen.getByLabelText("WiFi network") as HTMLInputElement).value).toBe("MyNet");
        expect((screen.getByLabelText("WiFi password") as HTMLInputElement).value).toBe("hunter2");
        const box = screen.getByLabelText(/Remember WiFi credentials/) as HTMLInputElement;
        expect(box.checked).toBe(true);
        fireEvent.click(box);
        expect(localStorage.getItem(key)).toBeNull();
      } finally {
        localStorage.removeItem(key);
      }
    });

    it("masks the WiFi password until its eye is pressed", () => {
      mockCloud();
      stubSerial(createPico());
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      const password = screen.getByLabelText("WiFi password") as HTMLInputElement;
      expect(password.type).toBe("password");
      fireEvent.click(screen.getByRole("button", { name: "Show the password" }));
      expect(password.type).toBe("text");
      fireEvent.click(screen.getByRole("button", { name: "Hide the password" }));
      expect(password.type).toBe("password");
    });

    it("tells the board its Inky Frame, this cloud, a claim code and the network, in that order", async () => {
      mockCloud();
      const port = createPico({ status: picoStatus({ config: { backendUrl: "http://10.0.0.5:8989" } }) });
      const requestPort = stubSerial(port);
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill();
      fireEvent.change(screen.getByLabelText("WiFi network"), { target: { value: "My Home WiFi" } });
      fireEvent.change(screen.getByLabelText("WiFi password"), { target: { value: 'pa"ss word' } });

      clickLink();
      await screen.findByTestId("pico-setup-done", undefined, { timeout: 4000 });

      expect(requestPort).toHaveBeenCalledTimes(1);
      expect(port.lines).toEqual([
        "usb_api status",
        // A frame of FrameOS Cloud has no backend, and does not enroll with one.
        'usb_api set backend ""',
        'usb_api set hardware "pimoroni_inky_frame_7_3"',
        `usb_api set cloud_url "${CLOUD}"`,
        'usb_api set claim_token "FRCT_minted"',
        'usb_api wifi "My Home WiFi" "pa\\"ss word"',
      ]);
      expect(port.opens).toBe(1);
      expect(port.closes).toBe(1);
      expect(mintBody()).toMatchObject({ name: "Hallway" });
      expect(mintBody()).not.toHaveProperty("frame_id");

      // Neither secret is in the log; what the board said it is, is.
      const log = screen.getByRole("status").textContent ?? "";
      expect(log).toContain("FrameOS 1.2.3 on a Pico W");
      expect(log).toContain("leaves to link to FrameOS Cloud");
      expect(log).toContain("> set claim_token (redacted)");
      expect(log).toContain("> wifi My Home WiFi (password redacted)");
      expect(log).not.toContain("FRCT_minted");
      expect(log).not.toContain("ss word");
      expect(log).toContain("appears in this workspace as pending: confirm it there");
      // The box to remember the network was left alone: nothing is kept.
      expect(localStorage.getItem("frameos-sd-image-wifi")).toBeNull();
    });

    it("restarts the board when no network is typed, and says where it gets one", async () => {
      mockCloud();
      const port = createPico();
      stubSerial(port);
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill();

      clickLink();
      await screen.findByTestId("pico-setup-done", undefined, { timeout: 4000 });

      expect(port.lines.at(-1)).toBe("usb_api restart");
      expect(port.lines.some((line) => line.startsWith("usb_api wifi"))).toBe(false);
      expect(screen.getByRole("status").textContent).toMatch(/FrameOS-XXXX setup hotspot/);
    });

    it("carries the scenes of the frame chosen in the panel on the claim code", async () => {
      mockCloud();
      stubSerial(createPico());
      render(<PicoCloudSetup cloudOrigin={CLOUD} sceneSourceFrameId="frame-1" />);
      fill();
      expect(screen.queryByTestId("starter-scenes")).toBeNull();

      clickLink();
      await screen.findByTestId("pico-setup-done", undefined, { timeout: 4000 });

      expect(mintBody()).toMatchObject({ name: "Hallway", scene_source_frame_id: "frame-1" });
      expect(mintBody()).not.toHaveProperty("scene_ids");
    });

    it("asks for a name and a board before anything is prompted or minted", async () => {
      mockCloud();
      const requestPort = stubSerial(createPico());
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);

      clickLink();
      expect((await screen.findByRole("alert")).textContent).toMatch(/Name the frame first/);
      fill({ board: "" });
      clickLink();
      await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/Pick your Inky Frame first/));

      expect(requestPort).not.toHaveBeenCalled();
      expect(fetched("/api/frames/claim-tokens")).toHaveLength(0);
    });

    it("refuses before the port prompt when the plan has no frame drawn by the cloud left", async () => {
      mockCloud({ cloudRendered: { count: 0, max_count: 0 } });
      const requestPort = stubSerial(createPico());
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill();

      clickLink();

      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toMatch(/A Pico needs a paid plan/);
      expect(screen.getByRole("link", { name: "See the plans" }).getAttribute("href")).toBe("/account/usage");
      expect(requestPort).not.toHaveBeenCalled();
      expect(fetched("/api/frames/claim-tokens")).toHaveLength(0);
    });

    it("says to do step 1 first when nothing on the port answers", async () => {
      mockCloud();
      const port = createPico({ status: null });
      stubSerial(port);
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill();

      clickLink();

      expect((await screen.findByRole("alert", undefined, { timeout: 4000 })).textContent).toMatch(
        /Nothing answered on this port\. If FrameOS is not on the board yet, do step 1 first\./,
      );
      // No code was spent on a board that cannot take one.
      expect(fetched("/api/frames/claim-tokens")).toHaveLength(0);
      expect(port.lines.every((line) => line === "usb_api status")).toBe(true);
      expect(port.closes).toBe(1);
      expect(screen.queryByTestId("pico-setup-done")).toBeNull();
    });

    it("says to do step 1 first when no port was there to pick", async () => {
      mockCloud();
      Object.defineProperty(navigator, "serial", {
        configurable: true,
        value: { requestPort: () => Promise.reject(new DOMException("No port selected by the user.", "NotFoundError")) },
      });
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill();

      clickLink();

      expect((await screen.findByRole("alert")).textContent).toMatch(
        /only shows up as a serial port once FrameOS runs on it: do step 1 first/,
      );
    });

    it("sends a board with FrameOS from before the cloud link back to step 1, as a drive if asked", async () => {
      mockCloud();
      const port = createPico({
        status: picoStatus({ version: "1.1.0", cloud: { state: "unsupported", url: "" } }),
      });
      const requestPort = stubSerial(port);
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill();

      clickLink();

      expect((await screen.findByRole("alert", undefined, { timeout: 4000 })).textContent).toMatch(
        /runs FrameOS 1\.1\.0, from before a Pico could link to FrameOS Cloud\. Put the firmware from step 1 on it/,
      );
      expect(fetched("/api/frames/claim-tokens")).toHaveLength(0);
      expect(port.lines).toEqual(["usb_api status"]);

      fireEvent.click(screen.getByRole("button", { name: "Restart the board as a drive" }));

      await waitFor(() => expect(port.lines.at(-1)).toBe("usb_api bootsel"));
      await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/restarted as a drive/));
      // The same port: nobody is asked to pick it twice.
      expect(requestPort).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("refuses a board that is the other Pico than the Inky Frame picked", async () => {
      mockCloud();
      const port = createPico({ status: picoStatus({ board: { target: "pico-2w", display: "none" } }) });
      stubSerial(port);
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill({ board: "pimoroni_inky_frame_5_7" });

      clickLink();

      expect((await screen.findByRole("alert", undefined, { timeout: 4000 })).textContent).toMatch(
        /This is a Pico 2 W, and the board picked above is built on a Pico W/,
      );
      expect(fetched("/api/frames/claim-tokens")).toHaveLength(0);
      expect(port.lines).toEqual(["usb_api status"]);
    });

    it("stops at the board's own words when it refuses a setting, and never restarts it", async () => {
      mockCloud();
      const port = createPico({
        answer: (line, say) => {
          if (line.startsWith("usb_api set cloud_url")) {
            say("__FRAMEOS_USB_ERROR__ set ESP_ERR_INVALID_ARG needs https, or http to a local address\n");
            return true;
          }
          return false;
        },
      });
      stubSerial(port);
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill();

      clickLink();

      expect((await screen.findByRole("alert", undefined, { timeout: 4000 })).textContent).toMatch(
        /The board refused `set cloud_url https:\/\/cloud\.example`: needs https, or http to a local address\. It is not linked\./,
      );
      expect(port.lines.some((line) => line.startsWith("usb_api set claim_token"))).toBe(false);
      expect(port.lines.some((line) => line === "usb_api restart" || line.startsWith("usb_api wifi"))).toBe(false);
      expect(screen.queryByTestId("pico-setup-done")).toBeNull();
      expect(port.closes).toBe(1);
    });

    it("explains a claim code the cloud would not make, in the flasher's words", async () => {
      mockCloud({ mint: () => Response.json({ error: "frame_limit_reached" }, { status: 409 }) });
      const port = createPico();
      stubSerial(port);
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill();

      clickLink();

      const alert = await screen.findByRole("alert", undefined, { timeout: 4000 });
      expect(alert.textContent).not.toMatch(/frame_limit_reached/);
      expect(alert.textContent?.length).toBeGreaterThan(20);
      // The board was asked what it is and told nothing.
      expect(port.lines).toEqual(["usb_api status"]);
    });

    it("refuses control characters in the WiFi fields before anything else", async () => {
      mockCloud();
      const requestPort = stubSerial(createPico());
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill();
      fireEvent.change(screen.getByLabelText("WiFi network"), { target: { value: "My\u0007Net" } });

      clickLink();

      expect((await screen.findByRole("alert")).textContent).toMatch(/line breaks or control characters/);
      expect(requestPort).not.toHaveBeenCalled();
    });
  });

  describe("once the board is told", () => {
    it("hands off to the enrolled frame when it appears in the account", async () => {
      // The first list is the snapshot from before the claim code; what
      // appears beyond it is the frame this board enrolled.
      let lists = 0;
      mockCloud({
        frames: () => {
          lists += 1;
          return lists === 1
            ? [{ id: "old-1", name: "Kitchen", status: "active" }]
            : [
                { id: "old-1", name: "Kitchen", status: "active" },
                { created_at: "2026-12-31T00:00:00Z", id: "new-9", name: "Hallway", status: "pending" },
              ];
        },
      });
      stubSerial(createPico());
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill();

      clickLink();

      const open = await screen.findByTestId("pico-setup-open-frame", undefined, { timeout: 5000 });
      expect(open.getAttribute("href")).toBe("/frames/new-9");
      const done = screen.getByTestId("pico-setup-done").textContent ?? "";
      expect(done).toContain("Hallway");
      expect(done).toContain("waiting for your confirmation");
    });

    it("watches for the frame, and stays quiet when the fleet could not be read", async () => {
      mockCloud();
      stubSerial(createPico());
      const view = render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill();
      clickLink();
      expect((await screen.findByTestId("pico-setup-done", undefined, { timeout: 4000 })).textContent).toMatch(
        /Watching for the frame to enroll/,
      );
      view.unmount();

      resetReleaseListingCacheForTests();
      mockCloud({
        frames: () => {
          throw new Error("frames list down");
        },
      });
      stubSerial(createPico());
      render(<PicoCloudSetup cloudOrigin={CLOUD} />);
      fill();
      clickLink();
      expect((await screen.findByTestId("pico-setup-done", undefined, { timeout: 4000 })).textContent).toBe("");
    });
  });

  describe("linking a board to a frame again", () => {
    const frame = { id: "abc-123", name: "Kitchen" };

    it("mints for that frame, asks for no name or scenes, and watches for no new frame", async () => {
      mockCloud({ mint: () => Response.json({ claim_token: "FRCT_rebind", frame_id: "abc-123" }) });
      const port = createPico({
        status: picoStatus({ board: { target: "pico-2w", display: "inky_frame_7_3_spectra" } }),
      });
      stubSerial(port);
      render(<PicoCloudSetup cloudOrigin={CLOUD} reenrollFrame={frame} />);

      expect(screen.queryByLabelText("Frame name")).toBeNull();
      expect(screen.queryByTestId("starter-scenes")).toBeNull();
      fireEvent.change(screen.getByLabelText("WiFi network"), { target: { value: "Home" } });
      fireEvent.click(screen.getByRole("button", { name: /connect & link again/i }));

      const done = await screen.findByTestId("pico-setup-done", undefined, { timeout: 4000 });
      expect(done.textContent).toMatch(/This board links back to .Kitchen.\./);
      expect(mintBody()).toEqual({ frame_id: "abc-123" });
      // The board keeps the Inky Frame it already knows it is.
      expect(port.lines).toEqual([
        "usb_api status",
        'usb_api set backend ""',
        `usb_api set cloud_url "${CLOUD}"`,
        'usb_api set claim_token "FRCT_rebind"',
        'usb_api wifi "Home"',
      ]);
      // A frame linked again is counted already, and is no new frame to find.
      expect(fetched("/api/account/usage")).toHaveLength(0);
      expect(fetched("/api/frames")).toHaveLength(0);
      expect(screen.queryByTestId("pico-setup-open-frame")).toBeNull();
      expect(screen.getByRole("status").textContent).toMatch(/links back to "Kitchen"/);
    });

    it("asks which Inky Frame it is when the board does not know", async () => {
      mockCloud({ mint: () => Response.json({ claim_token: "FRCT_rebind", frame_id: "abc-123" }) });
      const port = createPico();
      stubSerial(port);
      render(<PicoCloudSetup cloudOrigin={CLOUD} reenrollFrame={frame} />);

      fireEvent.click(screen.getByRole("button", { name: /connect & link again/i }));

      expect((await screen.findByRole("alert", undefined, { timeout: 4000 })).textContent).toMatch(
        /does not know which Inky Frame it is\. Pick the board above/,
      );
      expect(fetched("/api/frames/claim-tokens")).toHaveLength(0);
    });

    it("sends nothing when the cloud answers with a code for another frame", async () => {
      mockCloud({ mint: () => Response.json({ claim_token: "FRCT_other", frame_id: "someone-else" }) });
      const port = createPico();
      stubSerial(port);
      render(<PicoCloudSetup cloudOrigin={CLOUD} reenrollFrame={frame} />);
      fill({ name: "" });

      fireEvent.click(screen.getByRole("button", { name: /connect & link again/i }));

      expect((await screen.findByRole("alert", undefined, { timeout: 4000 })).textContent).toMatch(
        /enrollment for a different frame; nothing was sent to the board/,
      );
      expect(port.lines).toEqual(["usb_api status"]);
    });

    it("explains a frame that was revoked or is gone in the flasher's words", async () => {
      mockCloud({ mint: () => Response.json({ error: "frame_revoked" }, { status: 409 }) });
      stubSerial(createPico());
      render(<PicoCloudSetup cloudOrigin={CLOUD} reenrollFrame={frame} />);
      fill({ name: "" });

      fireEvent.click(screen.getByRole("button", { name: /connect & link again/i }));

      const alert = await screen.findByRole("alert", undefined, { timeout: 4000 });
      expect(alert.textContent).toMatch(/revoked/i);
      expect(alert.textContent).not.toMatch(/frame_revoked/);
    });

    it("borrows the port a log stream holds, and gives it back whatever happened", async () => {
      mockCloud({ mint: () => Response.json({ claim_token: "FRCT_rebind", frame_id: "abc-123" }) });
      const held = createPico();
      const requestPort = stubSerial(createPico());
      const takeHeldPort = vi.fn(() => Promise.resolve(held));
      const release = vi.fn(() => Promise.resolve());
      render(
        <PicoCloudSetup cloudOrigin={CLOUD} portHandoff={{ release, takeHeldPort }} reenrollFrame={frame} />,
      );
      fill({ name: "" });

      fireEvent.click(screen.getByRole("button", { name: /connect & link again/i }));
      await screen.findByTestId("pico-setup-done", undefined, { timeout: 4000 });

      expect(takeHeldPort).toHaveBeenCalledTimes(1);
      expect(requestPort).not.toHaveBeenCalled();
      expect(held.lines.at(-1)).toBe("usb_api restart");
      expect(held.closes).toBe(1);
      expect(release).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith(held);
    });

    it("borrows the port again to restart an old board as a drive, and gives it back again", async () => {
      mockCloud();
      const held = createPico({ status: picoStatus({ version: "1.1.0", cloud: { state: "unsupported" } }) });
      const takeHeldPort = vi.fn(() => Promise.resolve(held));
      const release = vi.fn(() => Promise.resolve());
      stubSerial(createPico());
      render(
        <PicoCloudSetup cloudOrigin={CLOUD} portHandoff={{ release, takeHeldPort }} reenrollFrame={frame} />,
      );
      fill({ name: "" });
      fireEvent.click(screen.getByRole("button", { name: /connect & link again/i }));
      await screen.findByRole("alert", undefined, { timeout: 4000 });
      expect(release).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("button", { name: "Restart the board as a drive" }));

      await waitFor(() => expect(release).toHaveBeenCalledTimes(2));
      expect(takeHeldPort).toHaveBeenCalledTimes(2);
      expect(held.lines).toEqual(["usb_api status", "usb_api bootsel"]);
      expect(held.opens).toBe(2);
      expect(held.closes).toBe(2);
    });

    it("asks for a port when none is held, and still gives the stream its turn back after a failure", async () => {
      mockCloud();
      const picked = createPico({ status: null });
      const requestPort = stubSerial(picked);
      const release = vi.fn(() => Promise.resolve());
      render(
        <PicoCloudSetup
          cloudOrigin={CLOUD}
          portHandoff={{ release, takeHeldPort: () => Promise.resolve(null) }}
          reenrollFrame={frame}
        />,
      );
      fill({ name: "" });

      fireEvent.click(screen.getByRole("button", { name: /connect & link again/i }));

      await screen.findByRole("alert", undefined, { timeout: 4000 });
      expect(requestPort).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith(picked);
    });
  });
});
