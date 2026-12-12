// A set of scenes over the USB console after a flash
// (frontend/src/scenes/workspace/embeddedFlashShared.tsx
// uploadScenesOverUsbAfterFlash): deflated for `usb_api scenes-deflated`,
// whole, which the board reads into its store as it inflates it. A board that
// cannot take it whole ("bad upload length" before READY: firmware before
// 2026-12-05 holds 512 KB of JSON at most, FOS_SCENES_HELD_MAX_BYTES) gets it
// in batches of what it holds, the first replacing the board's set and the
// rest added to it, and so does one that answers `store-busy`. Firmware
// without that command gets the scenes that fit one `upload-scenes`, then the
// rest a scene at a time with `scene-put`, and a restart when it holds the
// first set back.
import { inflateSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";

interface Sent {
  command: string;
  payload: Uint8Array | null;
}

const sent: Sent[] = [];
const logLines: string[] = [];
let answer: (command: string) => void = () => undefined;
// Bytes the board says it has stored of a set, after all of it was sent.
let stored: number[] = [];
let reportProgress = false;

vi.mock("../../../../../../frontend/src/models/embeddedUsbLogsModel", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runEmbeddedUsbApiCommand: vi.fn(
      async (
        _frameId: unknown,
        command: string,
        options?: {
          payload?: Uint8Array | string;
          onPayloadProgress?: (sentBytes: number) => void;
          onDeviceProgress?: (doneBytes: number) => void;
        },
      ) => {
        const payload = options?.payload;
        sent.push({ command, payload: payload instanceof Uint8Array ? payload : null });
        answer(command);
        if (payload instanceof Uint8Array && reportProgress) {
          options?.onPayloadProgress?.(Math.ceil(payload.byteLength / 2));
          options?.onPayloadProgress?.(payload.byteLength);
          stored.forEach((bytes) => options?.onDeviceProgress?.(bytes));
        }
        return { command: command.split(" ")[0] };
      },
    ),
    usbRestart: vi.fn(async () => {
      sent.push({ command: "restart", payload: null });
    }),
    resolveLiveSerialPort: vi.fn(async (port: unknown) => port),
    appendEmbeddedUsbLogLine: vi.fn((_frameId: unknown, line: string) => {
      logLines.push(line);
    }),
  };
});

import { uploadScenesOverUsbAfterFlash } from "../../../../../../frontend/src/scenes/workspace/embeddedFlashShared";
import {
  EMBEDDED_USB_WHOLE_SET_MAX_BYTES,
  deflateForUsb,
  embeddedUsbScenesBatches,
  embeddedUsbScenesUploadPlan,
} from "../../../../../../frontend/src/utils/embeddedUsbUpload";

function scene(id: string, kilobytes: number): Record<string, unknown> {
  return { id, pad: "x".repeat(kilobytes * 1024 - 20) };
}

function ids(scenes: readonly Record<string, unknown>[]): unknown[] {
  return scenes.map((entry) => entry.id);
}

function verbs(): string[] {
  return sent.map((entry) => entry.command.split(" ").slice(0, 2).join(" "));
}

/** What a `scenes-deflated` command carried, as the board inflates it; the
 * command names the inflated length, and the runner appends the sent one. */
function inflated(entry: Sent): Record<string, unknown>[] {
  const json = inflateSync(entry.payload!).toString("utf8");
  expect(entry.command).toMatch(new RegExp(`^scenes-deflated (set|put) ${Buffer.byteLength(json)}$`));
  return JSON.parse(json) as Record<string, unknown>[];
}

const WAITING =
  "UNKNOWN ERROR a scene upload is waiting to be applied, try again, payload=0, stateUsed=7179120, stateTotal=21798465";

describe("embeddedUsbScenesUploadPlan", () => {
  it("sends a set that fits in one upload whole", () => {
    const scenes = [scene("a", 100), scene("b", 100)];
    expect(embeddedUsbScenesUploadPlan(scenes)).toEqual({ whole: scenes, each: [] });
  });

  it("sends the first scenes that fit, then the rest alone", () => {
    const scenes = [scene("store", 64), scene("a", 200), scene("b", 200), scene("c", 100), scene("d", 10)];
    const plan = embeddedUsbScenesUploadPlan(scenes);
    expect(ids(plan.whole)).toEqual(["store", "a", "b"]);
    expect(ids(plan.each)).toEqual(["c", "d"]);
    expect(new TextEncoder().encode(JSON.stringify(plan.whole)).byteLength).toBeLessThanOrEqual(
      EMBEDDED_USB_WHOLE_SET_MAX_BYTES,
    );
  });

  it("always sends at least one scene whole, so the board's set is replaced", () => {
    const plan = embeddedUsbScenesUploadPlan([scene("big", 600), scene("small", 1)]);
    expect(ids(plan.whole)).toEqual(["big"]);
  });
});

describe("embeddedUsbScenesBatches", () => {
  it("cuts a set into batches that each fit what the board holds, in order", () => {
    const scenes = [scene("store", 64), scene("a", 200), scene("b", 200), scene("c", 300), scene("d", 300), scene("e", 1)];
    const batches = embeddedUsbScenesBatches(scenes);
    expect(batches.map(ids)).toEqual([["store", "a", "b"], ["c"], ["d", "e"]]);
    for (const batch of batches) {
      expect(new TextEncoder().encode(JSON.stringify(batch)).byteLength).toBeLessThanOrEqual(
        EMBEDDED_USB_WHOLE_SET_MAX_BYTES,
      );
    }
    expect(embeddedUsbScenesBatches([])).toEqual([]);
  });
});

describe("deflateForUsb", () => {
  it("is a zlib stream, which the board's tinfl checks by its Adler-32", async () => {
    const json = new TextEncoder().encode(JSON.stringify([scene("a", 30)]));
    const body = await deflateForUsb(json);
    // CMF 0x78: deflate with a 32 KB window, the zlib header tinfl parses.
    expect(body[0]).toBe(0x78);
    expect(body.byteLength).toBeLessThan(json.byteLength / 3);
    expect(new Uint8Array(inflateSync(body))).toEqual(json);
  });
});

describe("uploadScenesOverUsbAfterFlash", () => {
  beforeEach(() => {
    sent.length = 0;
    logLines.length = 0;
    answer = () => undefined;
    stored = [];
    reportProgress = false;
  });

  it("uploads a small set in one deflated command", async () => {
    const statuses: string[] = [];
    const scenes = [scene("a", 10), scene("b", 10)];
    await expect(
      uploadScenesOverUsbAfterFlash("flasher", scenes, {} as SerialPort, (message) => statuses.push(message)),
    ).resolves.toBe(true);
    expect(verbs()).toEqual(["scenes-deflated set"]);
    expect(inflated(sent[0]!)).toEqual(scenes);
    expect(statuses).toEqual(["Uploading 2 scene(s) over USB"]);
  });

  it("uploads a set bigger than the board holds in memory in one deflated command too", async () => {
    // The board reads it into its store as it inflates it: one change, so a
    // cable pulled halfway leaves the set the board had.
    const statuses: string[] = [];
    const scenes = [scene("store", 64), scene("a", 300), scene("b", 300), scene("c", 300), scene("d", 1)];
    await uploadScenesOverUsbAfterFlash("flasher", scenes, {} as SerialPort, (message) => statuses.push(message));
    expect(verbs()).toEqual(["scenes-deflated set"]);
    expect(inflated(sent[0]!)).toEqual(scenes);
    expect(statuses).toEqual(["Uploading 5 scene(s) over USB"]);
  });

  it("uploads a big set in deflated batches to a board that cannot take it whole", async () => {
    // Firmware before 2026-12-05 refuses a set past 512 KB before READY.
    answer = (command) => {
      const [verb, mode, bytes] = command.split(" ");
      if (verb === "scenes-deflated" && mode === "set" && Number(bytes) > EMBEDDED_USB_WHOLE_SET_MAX_BYTES) {
        throw new Error("ERROR scenes-deflated ESP_ERR_INVALID_SIZE bad upload length");
      }
    };
    const statuses: string[] = [];
    const scenes = [scene("store", 64), scene("a", 300), scene("b", 300), scene("c", 300), scene("d", 1)];
    await uploadScenesOverUsbAfterFlash("flasher", scenes, {} as SerialPort, (message) => statuses.push(message));
    // The refused set is asked once, not three times.
    expect(verbs()).toEqual([
      "scenes-deflated set",
      "scenes-deflated set",
      "scenes-deflated put",
      "scenes-deflated put",
    ]);
    const batches = sent.slice(1).map(inflated);
    expect(batches.map(ids)).toEqual([["store", "a"], ["b"], ["c", "d"]]);
    expect(batches.flat()).toEqual(scenes);
    expect(statuses).toEqual([
      "Uploading 5 scene(s) over USB",
      "Uploading scenes 1 to 2 of 5 over USB",
      "Uploading scene 3 of 5 over USB",
      "Uploading scenes 4 to 5 of 5 over USB",
    ]);
    expect(logLines.some((line) => line.includes("in 3 parts"))).toBe(true);
  });

  it("sends batches to a board that still has a set from before its flash to load", async () => {
    // Flashed again, a board keeps /state and waits out its Wi-Fi portal with
    // that set never applied: 2026.12.2 answers every whole set `store-busy`,
    // after all of its bytes (the reTerminal Sticky, 2026-12-12).
    answer = (command) => {
      const [verb, mode, bytes] = command.split(" ");
      if (verb === "scenes-deflated" && mode === "set" && Number(bytes) > EMBEDDED_USB_WHOLE_SET_MAX_BYTES) {
        throw new Error("UNKNOWN ERROR store-busy, payload=6211200, stateUsed=934401, stateTotal=21798465");
      }
    };
    const scenes = [scene("store", 64), scene("a", 300), scene("b", 300)];
    await expect(uploadScenesOverUsbAfterFlash("flasher", scenes, {} as SerialPort, () => undefined)).resolves.toBe(
      true,
    );
    expect(verbs()).toEqual(["scenes-deflated set", "scenes-deflated set", "scenes-deflated put"]);
    expect(sent.slice(1).flatMap(inflated)).toEqual(scenes);
  });

  it("sends batches from the start to the release that refuses a whole set after all of it was sent", async () => {
    const scenes = [scene("store", 64), scene("a", 300), scene("b", 300)];
    const upload = (release: string) =>
      uploadScenesOverUsbAfterFlash("flasher", scenes, {} as SerialPort, () => undefined, () => undefined, release);
    await upload("v2026.12.2");
    expect(verbs()).toEqual(["scenes-deflated set", "scenes-deflated put"]);
    expect(sent.flatMap(inflated)).toEqual(scenes);

    sent.length = 0;
    await upload("v2026.12.20");
    expect(verbs()).toEqual(["scenes-deflated set"]);
  });

  it("shows how much of a whole set was sent, then how much of it the board stored", async () => {
    reportProgress = true;
    const scenes = [scene("a", 10), scene("b", 10)];
    const bytes = Buffer.byteLength(JSON.stringify(scenes));
    stored = [0, Math.ceil(bytes / 4), bytes];
    const statuses: string[] = [];
    const progress: (number | null)[] = [];
    await uploadScenesOverUsbAfterFlash(
      "flasher",
      scenes,
      {} as SerialPort,
      (message) => statuses.push(message),
      (percent) => progress.push(percent),
    );
    expect(progress[0]).toBeGreaterThanOrEqual(50);
    expect(progress.slice(1)).toEqual([100, null, 0, 25, 100, null]);
    expect(statuses).toEqual([
      "Uploading 2 scene(s) over USB",
      "Storing 2 scene(s) on the board. This can take a few minutes.",
    ]);
  });

  it("shows one bar across the batches of a set", async () => {
    reportProgress = true;
    answer = (command) => {
      const [verb, mode, bytes] = command.split(" ");
      if (verb === "scenes-deflated" && mode === "set" && Number(bytes) > EMBEDDED_USB_WHOLE_SET_MAX_BYTES) {
        throw new Error("ERROR scenes-deflated ESP_ERR_INVALID_SIZE bad upload length");
      }
    };
    const scenes = [scene("a", 300), scene("b", 300), scene("c", 300), scene("d", 300)];
    const progress: (number | null)[] = [];
    await uploadScenesOverUsbAfterFlash(
      "flasher",
      scenes,
      {} as SerialPort,
      () => undefined,
      (percent) => progress.push(percent),
    );
    expect(progress.filter((percent) => percent !== null)).toEqual([12, 25, 37, 50, 62, 75, 87, 100]);
    expect(progress.at(-1)).toBeNull();
  });

  it("takes the bar away when the upload fails", async () => {
    answer = () => {
      throw new Error("ERROR scenes-deflated ESP_ERR_INVALID_ARG bad upload length");
    };
    const progress: (number | null)[] = [];
    await expect(
      uploadScenesOverUsbAfterFlash(
        "flasher",
        [scene("a", 1)],
        {} as SerialPort,
        () => undefined,
        (percent) => progress.push(percent),
      ),
    ).rejects.toThrow(/bad upload length/);
    expect(progress).toEqual([null]);
  });

  it("does not split a set the board refuses for another reason", async () => {
    answer = (command) => {
      if (command.startsWith("scenes-deflated")) {
        throw new Error("ERROR scenes-deflated ESP_ERR_INVALID_ARG not one scene object with an id");
      }
    };
    const scenes = [scene("store", 64), scene("a", 300), scene("b", 300)];
    await expect(uploadScenesOverUsbAfterFlash("flasher", scenes, {} as SerialPort, () => undefined)).rejects.toThrow(
      /not one scene object/,
    );
    expect(verbs().every((verb) => verb === "scenes-deflated set")).toBe(true);
  });

  it("tries a batch the board did not take again", async () => {
    // The retry's wait alone: the deflate stream's own work stays real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let failures = 1;
      answer = (command) => {
        const [verb, mode, bytes] = command.split(" ");
        if (verb === "scenes-deflated" && mode === "set" && Number(bytes) > EMBEDDED_USB_WHOLE_SET_MAX_BYTES) {
          throw new Error("ERROR scenes-deflated ESP_ERR_INVALID_SIZE bad upload length");
        }
        if (command.startsWith("scenes-deflated put") && failures-- > 0) {
          throw new Error("Timed out waiting for USB command response: scenes-deflated put");
        }
      };
      const statuses: string[] = [];
      const scenes = [scene("store", 64), scene("a", 300), scene("b", 300)];
      let settled = false;
      const done = uploadScenesOverUsbAfterFlash("flasher", scenes, {} as SerialPort, (message) =>
        statuses.push(message),
      ).finally(() => {
        settled = true;
      });
      while (!settled) {
        await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(1000);
      }
      await expect(done).resolves.toBe(true);
      expect(verbs()).toEqual([
        "scenes-deflated set",
        "scenes-deflated set",
        "scenes-deflated put",
        "scenes-deflated put",
      ]);
      expect(statuses).toContain("Retrying scene 3 of 3 over USB (2/3)");
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the set as it is to firmware that does not know the deflated command", async () => {
    answer = (command) => {
      if (command.startsWith("scenes-deflated")) {
        throw new Error("UNKNOWN ERROR unknown subcommand");
      }
    };
    const statuses: string[] = [];
    const scenes = [scene("store", 64), scene("a", 300), scene("b", 300), scene("c", 300)];
    await uploadScenesOverUsbAfterFlash("flasher", scenes, {} as SerialPort, (message) => statuses.push(message));
    // Asked once, never again: the board answered before READY.
    expect(verbs()).toEqual(["scenes-deflated set", "upload-scenes", "scene-put", "scene-put"]);
    expect(sent.slice(1).every((entry) => entry.payload!.byteLength <= EMBEDDED_USB_WHOLE_SET_MAX_BYTES)).toBe(true);
    expect(statuses.slice(1)).toEqual([
      "Uploading 2 of 4 scenes over USB",
      "Uploading scene 3 of 4 over USB",
      "Uploading scene 4 of 4 over USB",
    ]);
  });

  it("restarts firmware that holds the first set back, once, and sends the rest", async () => {
    // A board with no network yet: its render task never applies the set the
    // first upload stored, and firmware through 2026.11.14 refuses every put
    // on top of it until a boot (the reTerminal Sticky, 2026-11-25).
    answer = (command) => {
      if (command.startsWith("scenes-deflated")) {
        throw new Error("UNKNOWN ERROR unknown subcommand");
      }
      if (command === "scene-put" && !sent.some((entry) => entry.command === "restart")) {
        throw new Error(WAITING);
      }
    };
    const statuses: string[] = [];
    const scenes = [scene("store", 64), scene("a", 300), scene("b", 300), scene("c", 300)];
    await expect(
      uploadScenesOverUsbAfterFlash("flasher", scenes, {} as SerialPort, (message) => statuses.push(message)),
    ).resolves.toBe(true);
    // The refused put is not sent again as it is (three times a scene's bytes
    // on the cable for the same answer): a restart, the board answers, the
    // put again.
    expect(sent.map((entry) => entry.command.split(" ")[0])).toEqual([
      "scenes-deflated",
      "upload-scenes",
      "scene-put",
      "restart",
      "status",
      "scene-put",
      "scene-put",
    ]);
    expect(statuses).toContain(
      "Restarting the board so it takes the rest of the scenes. Leave its screen and keys alone until it is done.",
    );
    expect(logLines.some((line) => line.includes("holds back the first 2 scenes"))).toBe(true);
  });

  it("gives up when the board holds the set back after a restart too", async () => {
    answer = (command) => {
      if (command.startsWith("scenes-deflated")) {
        throw new Error("UNKNOWN ERROR unknown subcommand");
      }
      if (command === "scene-put") {
        throw new Error(WAITING);
      }
    };
    const scenes = [scene("store", 64), scene("a", 300), scene("b", 300)];
    await expect(uploadScenesOverUsbAfterFlash("flasher", scenes, {} as SerialPort, () => undefined)).rejects.toThrow(
      /waiting to be applied/,
    );
    expect(sent.filter((entry) => entry.command === "restart")).toHaveLength(1);
  });

  it("sends nothing when there is nothing to send", async () => {
    await expect(uploadScenesOverUsbAfterFlash("flasher", [], {} as SerialPort, () => undefined)).resolves.toBe(
      false,
    );
    expect(sent).toEqual([]);
  });
});
