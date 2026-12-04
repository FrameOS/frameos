import { strToU8, zipSync, zlibSync } from "fflate";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  isProvablyFullyTransparentImage,
  listingIconOf,
  maxVersionMessageLength,
  normalizeVersionMessage,
  nimSceneNames,
  validateSceneZip,
} from "./store";

// Minimal PNG writer for the detector tests: real chunk layout, real CRCs,
// real zlib IDAT — the pieces the detector actually parses.

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function png({
  bitDepth = 8,
  colorType = 6,
  extraChunks = [] as Uint8Array[],
  filteredData,
  height,
  interlace = 0,
  width,
}: {
  bitDepth?: number;
  colorType?: number;
  extraChunks?: Uint8Array[];
  filteredData: Uint8Array;
  height: number;
  interlace?: number;
  width: number;
}): Buffer {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = interlace;
  const parts = [
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...extraChunks,
    chunk("IDAT", zlibSync(filteredData)),
    chunk("IEND", new Uint8Array(0)),
  ];
  return Buffer.concat(parts.map((part) => Buffer.from(part)));
}

// Filtered scanline stream from raw per-row pixel bytes: row 0 uses Sub,
// later rows use Up. This makes the FILTERED bytes deltas — a detector that
// scanned the inflated stream without unfiltering would misjudge alpha.
function filterRows(rows: number[][], channels: number): Uint8Array {
  const stride = rows[0]!.length;
  const out = new Uint8Array(rows.length * (1 + stride));
  let position = 0;
  let previous: number[] = new Array(stride).fill(0);
  rows.forEach((row, index) => {
    out[position++] = index === 0 ? 1 : 2; // Sub, then Up
    for (let x = 0; x < stride; x++) {
      const reference = index === 0 ? (x >= channels ? row[x - channels]! : 0) : previous[x]!;
      out[position++] = (row[x]! - reference) & 0xff;
    }
    previous = row;
  });
  return out;
}

function plainRows(rows: number[][]): Uint8Array {
  const stride = rows[0]!.length;
  const out = new Uint8Array(rows.length * (1 + stride));
  let position = 0;
  for (const row of rows) {
    out[position++] = 0;
    out.set(row, position);
    position += stride;
  }
  return out;
}

const transparentRgba = (width: number, height: number) =>
  png({
    filteredData: plainRows(
      Array.from({ length: height }, () => new Array(width * 4).fill(0)),
    ),
    height,
    width,
  });

describe("isProvablyFullyTransparentImage", () => {
  it("proves a fully transparent 8-bit RGBA PNG", () => {
    expect(isProvablyFullyTransparentImage(transparentRgba(3, 2))).toBe(true);
  });

  it("proves transparency across all five filter types", () => {
    // All-zero rows reconstruct to zero under every filter; make sure none
    // of the filter branches throws or misjudges.
    const stride = 3 * 4;
    const data = new Uint8Array(5 * (1 + stride));
    for (let y = 0; y < 5; y++) {
      data[y * (1 + stride)] = y; // filter types 0..4
    }
    expect(
      isProvablyFullyTransparentImage(
        png({ filteredData: data, height: 5, width: 3 }),
      ),
    ).toBe(true);
  });

  it("accepts the same PNG with a single nonzero alpha byte", () => {
    const rows = Array.from({ length: 2 }, () => new Array(3 * 4).fill(0));
    rows[1]![11] = 1; // last pixel of row 1: alpha 1
    expect(
      isProvablyFullyTransparentImage(
        png({ filteredData: plainRows(rows), height: 2, width: 3 }),
      ),
    ).toBe(false);
  });

  it("unfilters before judging: opaque pixels hidden behind filter deltas", () => {
    // Every pixel is opaque, but Sub/Up filtering leaves exactly one nonzero
    // byte in the whole filtered stream. Raw-stream scanning would call this
    // \"almost all zero\"; correct unfiltering proves it is fully opaque.
    const opaqueRow = [0, 0, 0, 255, 0, 0, 0, 255];
    expect(
      isProvablyFullyTransparentImage(
        png({
          filteredData: filterRows([opaqueRow, opaqueRow], 4),
          height: 2,
          width: 2,
        }),
      ),
    ).toBe(false);
  });

  it("proves a fully transparent greyscale+alpha PNG", () => {
    expect(
      isProvablyFullyTransparentImage(
        png({
          colorType: 4,
          filteredData: plainRows([new Array(2 * 2).fill(0)]),
          height: 1,
          width: 2,
        }),
      ),
    ).toBe(true);
  });

  it("accepts opaque color modes without inflating: RGB and palette", () => {
    expect(
      isProvablyFullyTransparentImage(
        png({
          colorType: 2,
          filteredData: plainRows([new Array(2 * 3).fill(0)]),
          height: 1,
          width: 2,
        }),
      ),
    ).toBe(false);
    expect(
      isProvablyFullyTransparentImage(
        png({
          colorType: 3,
          extraChunks: [chunk("PLTE", new Uint8Array([0, 0, 0]))],
          filteredData: plainRows([[0, 0]]),
          height: 1,
          width: 2,
        }),
      ),
    ).toBe(false);
  });

  it("accepts what it cannot prove: interlaced, 16-bit, tRNS", () => {
    expect(
      isProvablyFullyTransparentImage(
        png({
          filteredData: plainRows([new Array(2 * 4).fill(0)]),
          height: 1,
          interlace: 1,
          width: 2,
        }),
      ),
    ).toBe(false);
    expect(
      isProvablyFullyTransparentImage(
        png({
          bitDepth: 16,
          filteredData: plainRows([new Array(2 * 8).fill(0)]),
          height: 1,
          width: 2,
        }),
      ),
    ).toBe(false);
    expect(
      isProvablyFullyTransparentImage(
        png({
          extraChunks: [chunk("tRNS", new Uint8Array([0]))],
          filteredData: plainRows([new Array(2 * 4).fill(0)]),
          height: 1,
          width: 2,
        }),
      ),
    ).toBe(false);
  });

  it("accepts non-PNG bytes and malformed PNGs without throwing", () => {
    // JPEG header
    expect(
      isProvablyFullyTransparentImage(
        Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0, 0, 0, 0, 0, 0, 0, 0]),
      ),
    ).toBe(false);
    // PNG signature followed by garbage (the shape old tests upload)
    expect(
      isProvablyFullyTransparentImage(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]),
      ),
    ).toBe(false);
    // Valid structure but truncated IDAT: cannot prove, accept.
    const valid = transparentRgba(4, 4);
    expect(
      isProvablyFullyTransparentImage(valid.subarray(0, valid.length - 20)),
    ).toBe(false);
    // Corrupt zlib stream inside a well-formed chunk list.
    const corrupt = png({
      filteredData: plainRows([new Array(2 * 4).fill(0)]),
      height: 1,
      width: 2,
    });
    // Signature (8) + IHDR chunk (25) + IDAT length/type (8) = first byte of
    // the zlib stream; flipping it makes unzlibSync throw.
    corrupt[41] = corrupt[41]! ^ 0xff;
    expect(isProvablyFullyTransparentImage(corrupt)).toBe(false);
    // Empty / tiny buffers.
    expect(isProvablyFullyTransparentImage(Buffer.alloc(0))).toBe(false);
    expect(isProvablyFullyTransparentImage(Buffer.alloc(40))).toBe(false);
  });
});

describe("validateSceneZip transparency rejection", () => {
  function sceneZip(image: Buffer) {
    return Buffer.from(
      zipSync({
        "Scene/image.jpg": new Uint8Array(image),
        "Scene/scenes.json": strToU8(JSON.stringify([{ id: "s1", nodes: [] }])),
        "Scene/template.json": strToU8(
          JSON.stringify({ image: "./image.jpg", name: "Scene" }),
        ),
      }),
    );
  }

  it("rejects a scene marked as a layout that cannot be one", () => {
    const zip = (scene: Record<string, unknown>) =>
      Buffer.from(
        zipSync({
          "scenes.json": strToU8(JSON.stringify([{ id: "a", nodes: [], edges: [], ...scene }])),
          "template.json": strToU8(JSON.stringify({ name: "Scene" })),
        }),
      );
    expect(validateSceneZip(zip({ settings: { isLayout: true } }))).toEqual({
      ok: false,
      error: "invalid_layout_scene",
    });
    expect(validateSceneZip(zip({ settings: {} })).ok).toBe(true);
  });

  it("says when the scene a pack starts on is a layout, and a desktop, for the layouts shelves", () => {
    const pack = (scenes: unknown) =>
      validateSceneZip(
        Buffer.from(
          zipSync({
            "scenes.json": strToU8(JSON.stringify(scenes)),
            "template.json": strToU8(JSON.stringify({ name: "Scene" })),
          }),
        ),
      );
    const sample = JSON.parse(
      readFileSync(join(__dirname, "../../../../../repo/scenes/samples/Polaroid layout/scenes.json"), "utf8"),
    );
    const layout = pack(sample);
    expect(layout.ok && layout.value.isLayout).toBe(true);
    expect(layout.ok && layout.value.isDesktop).toBe(false);
    const desktop = pack(
      JSON.parse(
        readFileSync(join(__dirname, "../../../../../repo/scenes/samples/Windows 98 layout/scenes.json"), "utf8"),
      ),
    );
    expect(desktop.ok && desktop.value.isLayout).toBe(true);
    expect(desktop.ok && desktop.value.isDesktop).toBe(true);
    const plain = pack([{ id: "a", nodes: [], edges: [], settings: {} }]);
    expect(plain.ok).toBe(true);
    expect(plain.ok && plain.value.isLayout).toBe(false);
    expect(plain.ok && plain.value.isDesktop).toBe(false);
    // A scene that names one of the store's categories by its title is filed
    // under it; a name of its own is not one of the store's.
    expect(plain.ok && plain.value.sceneCategory).toBeUndefined();
    const named = pack([{ id: "a", nodes: [], edges: [], settings: { category: "Games" } }]);
    expect(named.ok && named.value.sceneCategory).toBe("games");
    // A title the store had before files it under the shelf that took its place.
    const former = pack([{ id: "a", nodes: [], edges: [], settings: { category: "Tools & utilities" } }]);
    expect(former.ok && former.value.sceneCategory).toBe("utilities");
    // A scene is never on a layouts' shelf, and a layout always on its kind's.
    const posing = pack([{ id: "a", nodes: [], edges: [], settings: { category: "Multi app layouts" } }]);
    expect(posing.ok && posing.value.sceneCategory).toBeUndefined();
    expect(desktop.ok && desktop.value.sceneCategory).toBe("desktops");
    expect(layout.ok && layout.value.sceneCategory).toBe("layouts");
    // One made for a device is on Device layouts, whatever it says; a scene
    // that says it is for a device is still a scene.
    for (const sample of ["reTerminal layout", "reTerminal Sticky layout"]) {
      const made = pack(
        JSON.parse(readFileSync(join(__dirname, `../../../../../repo/scenes/samples/${sample}/scenes.json`), "utf8")),
      );
      expect(made.ok && made.value.sceneCategory).toBe("devices");
    }
    const withDevices = (devices: unknown) =>
      pack(sample.map((scene: { settings?: object }) => ({
        ...scene,
        settings: { ...scene.settings, category: "Single app layouts", devices },
      })));
    const forDevice = withDevices(["seeed_reterminal_e1001"]);
    expect(forDevice.ok && forDevice.value.sceneCategory).toBe("devices");
    const noDevice = withDevices(["Not an id!"]);
    expect(noDevice.ok && noDevice.value.sceneCategory).toBe("layouts");
    const sceneForDevice = pack([{ id: "a", nodes: [], edges: [], settings: { devices: ["seeed_reterminal_e1001"] } }]);
    expect(sceneForDevice.ok).toBe(true);
    expect(sceneForDevice.ok && sceneForDevice.value.sceneCategory).toBeUndefined();
    // What it needs of a frame is read from it.
    const fast = pack([{ id: "a", nodes: [], edges: [], settings: { refreshInterval: 0.05 } }]);
    expect(fast.ok && fast.value.needs).toEqual(["fast"]);
    expect(plain.ok && plain.value.needs).toEqual([]);
    const own = pack([{ id: "a", nodes: [], edges: [], settings: { category: "Clocks" } }]);
    expect(own.ok && own.value.sceneCategory).toBeUndefined();
  });

  it("rejects a zip whose preview is proven fully transparent", () => {
    const result = validateSceneZip(sceneZip(transparentRgba(4, 4)));
    expect(result).toEqual({
      ok: false,
      error: "preview_image_fully_transparent",
    });
  });

  it("rejects a cover whose bytes carry no image signature", () => {
    const result = validateSceneZip(
      sceneZip(Buffer.from("<html><script>alert(1)</script></html>", "utf8")),
    );
    expect(result).toEqual({ ok: false, error: "preview_image_not_image" });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(validateSceneZip(sceneZip(jpeg)).ok).toBe(true);
  });

  it("accepts a zip whose preview has visible pixels", () => {
    const rows = [new Array(4 * 4).fill(0)];
    rows[0]![3] = 255;
    const result = validateSceneZip(
      sceneZip(png({ filteredData: plainRows(rows), height: 1, width: 4 })),
    );
    expect(result.ok).toBe(true);
  });
});

describe("validateSceneZip photo share links", () => {
  const zipWith = (album: string) =>
    Buffer.from(
      zipSync({
        "Album/scenes.json": strToU8(
          JSON.stringify([{ id: "s", nodes: [{ data: { config: { album } }, id: "n", type: "app" }] }]),
        ),
        "Album/template.json": strToU8(JSON.stringify({ name: "Album" })),
      }),
    );

  it("records whether the scenes hold a Photos share link", () => {
    const link = `/api/photos/shared/pk_${"a".repeat(32)}`;
    const withLink = validateSceneZip(zipWith(link));
    expect(withLink.ok && withLink.value.photoShareLink).toBe(true);
    const without = validateSceneZip(zipWith("https://example.com/photo.jpg"));
    expect(without.ok && without.value.photoShareLink).toBe(false);
  });
});

describe("the listing's icon", () => {
  const house = "M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z";
  const star = "M12 2l3 7h7l-6 5 2 8-6-4-6 4 2-8-6-5h7z";
  const pack = (scenes: unknown) => {
    const result = validateSceneZip(
      Buffer.from(
        zipSync({
          "Pack/scenes.json": strToU8(JSON.stringify(scenes)),
          "Pack/template.json": strToU8(JSON.stringify({ name: "Pack" })),
        }),
      ),
    );
    if (!result.ok) {
      throw new Error(result.error);
    }
    return result.value.icon;
  };
  const scene = (id: string, settings: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    edges: [],
    id,
    nodes: [],
    settings,
    ...extra,
  });

  it("is the main scene's settings.icon, trimmed, read when a zip is published", () => {
    expect(pack([scene("a", { icon: ` ${house}\n` })])).toBe(house);
    expect(pack([scene("a", {})])).toBeNull();
    expect(pack([{ id: "a", nodes: [] }])).toBeNull();
  });

  it("stands for the scene a pack starts on: the default one, else the first", () => {
    expect(pack([scene("a", { icon: house }), scene("b", { icon: star })])).toBe(house);
    expect(pack([scene("a", { icon: house }), scene("b", { icon: star }, { default: true })])).toBe(star);
    // Another scene's icon does not stand in for the main one's.
    expect(pack([scene("a", {}), scene("b", { icon: star })])).toBeNull();
    expect(pack([scene("a", { icon: house }), scene("b", {}, { default: true })])).toBeNull();
  });

  it("is no icon when the value is not one (docs/scene-icon-fixtures.json has the rule)", () => {
    expect(pack([scene("a", { icon: `<svg><path d="${house}"/></svg>` })])).toBeNull();
    expect(pack([scene("a", { icon: "L1 1z" })])).toBeNull();
    expect(pack([scene("a", { icon: `M0 0${"h1".repeat(511)}` })])).toBeNull();
    expect(pack([scene("a", { icon: 42 })])).toBeNull();
  });

  it("reads scenes nothing has checked yet", () => {
    expect(listingIconOf(undefined)).toBeNull();
    expect(listingIconOf({ settings: { icon: house } })).toBeNull();
    expect(listingIconOf([null, scene("b", { icon: house })])).toBeNull();
    expect(listingIconOf(["a", scene("b", { icon: house }, { default: true })])).toBe(house);
    expect(listingIconOf([{ id: "a", settings: "M0 0h1z" }])).toBeNull();
  });
});

describe("normalizeVersionMessage", () => {
  it("keeps a trimmed single line", () => {
    expect(normalizeVersionMessage("  Bigger clock  ")).toBe("Bigger clock");
    expect(normalizeVersionMessage("Bigger clock,\n  warmer palette")).toBe(
      "Bigger clock, warmer palette",
    );
  });

  it("treats an empty or non-string message as none", () => {
    expect(normalizeVersionMessage("")).toBeNull();
    expect(normalizeVersionMessage("   \n ")).toBeNull();
    expect(normalizeVersionMessage(undefined)).toBeNull();
    expect(normalizeVersionMessage(42)).toBeNull();
  });

  it("caps a long message rather than rejecting the save", () => {
    const message = normalizeVersionMessage("x".repeat(500));
    expect(message).toHaveLength(maxVersionMessageLength);
  });
});

describe("nimSceneNames", () => {
  const renderEvent = { data: { keyword: "render" }, id: "e1", type: "event" };
  it("names the scenes that carry Nim and nothing else (an old compiled stamp alone is nothing)", () => {
    const scenes = [
      { id: "js", name: "Fine", nodes: [renderEvent], settings: { execution: "interpreted" } },
      { id: "explicit", name: "Old", nodes: [renderEvent], settings: { execution: "compiled" } },
      { id: "nimnode", name: "Nim node", nodes: [renderEvent, { data: { code: "1 + 1", codeArgs: [] }, id: "c1", type: "code" }] },
      { id: "nimapp", apps: { x: { sources: { "app.nim": "proc run*() = discard" } } }, nodes: [renderEvent] },
      { id: "jsapp", apps: { x: { sources: { "app.nim": "…", "app.ts": "export function get() {}" } } }, nodes: [renderEvent] },
      { id: "source", nodes: [renderEvent, { data: {}, id: "s1", type: "source" }] },
      "junk",
    ];
    expect(nimSceneNames(scenes)).toEqual(["Nim node", "nimapp", "source"]);
    expect(nimSceneNames("nope")).toEqual([]);
  });
});
