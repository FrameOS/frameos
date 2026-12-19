// The frame's sound as the settings read it from either plane
// (docs/audio.md, frontend/src/utils/frameSound.ts): the volume, the outputs
// the frame reported and the choices of where each kind of sound plays. The
// section itself is frame-sound-settings.test.tsx and, on the cloud,
// cloud-frame-settings-panel.test.tsx.
import { describe, expect, it } from "vitest";
import {
  PI_SOUND_OUTPUTS,
  automaticSoundLabel,
  frameSoundOutputs,
  soundOutputChoices,
  soundRouteOf,
  volumeOf,
} from "../../../../../../frontend/src/utils/frameSound";

describe("the frame's sound, read from either plane", () => {
  it("holds the volume to 0..100, 100 when unset", () => {
    expect(volumeOf(undefined)).toBe(100);
    expect(volumeOf("40")).toBe(40);
    expect(volumeOf(" ")).toBe(100);
    expect(volumeOf(-5)).toBe(0);
    expect(volumeOf(140)).toBe(100);
    expect(volumeOf(33.4)).toBe(33);
  });

  it("reads the outputs from the cloud's hardware report or a backend's `sound`, each once", () => {
    const hdmi = { id: "alsa:vc4hdmi0", kind: "hdmi", name: "HDMI 1", present: true, media: true };
    expect(frameSoundOutputs({ hardware: { soundOutputs: [hdmi] } })).toEqual([hdmi]);
    expect(frameSoundOutputs({ sound: { outputs: [hdmi, hdmi, { nope: 1 }, { id: "x", kind: "usb" }] } })).toEqual([
      hdmi,
      // A name left out is its id; present unless it says not.
      { id: "x", kind: "usb", name: "x", present: true },
    ]);
    expect(frameSoundOutputs({})).toEqual([]);
  });

  it("offers Automatic, the outputs, a Pi's usual three when it said none, and keeps a choice off the list", () => {
    expect(soundOutputChoices([], "")).toEqual([
      { value: "", label: "Automatic" },
      ...PI_SOUND_OUTPUTS.map((output) => ({ value: output.id, label: output.name })),
    ]);
    expect(PI_SOUND_OUTPUTS.map((output) => output.id)).toEqual(["alsa:vc4hdmi0", "alsa:vc4hdmi1", "alsa:Headphones"]);
    const outputs = [{ id: "speaker", kind: "speaker", name: "Speaker", present: false, feedback: true }];
    expect(soundOutputChoices(outputs, "bt:00:11")).toEqual([
      { value: "", label: "Automatic" },
      { value: "speaker", label: "Speaker (not connected)" },
      { value: "bt:00:11", label: "bt:00:11 (not seen)" },
    ]);
    expect(automaticSoundLabel(outputs, "feedback", "")).toBe("Automatic (now Speaker)");
    expect(automaticSoundLabel(outputs, "feedback", "speaker")).toBe("Automatic");
    expect(automaticSoundLabel(outputs, "media", "")).toBe("Automatic");
    expect(soundRouteOf({ media: "alsa:vc4hdmi0", other: 1 })).toEqual({ media: "alsa:vc4hdmi0", feedback: "" });
    expect(soundRouteOf(null)).toEqual({ media: "", feedback: "" });
  });
});
