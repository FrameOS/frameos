// The frame's sound as the settings read it from either plane
// (docs/audio.md, frontend/src/utils/frameSound.ts): the volume, the outputs
// the frame reported and the choices of where each kind of sound plays. The
// section itself is frame-sound-settings.test.tsx and, on the cloud,
// cloud-frame-settings-panel.test.tsx.
import { describe, expect, it } from "vitest";
import {
  PI_SOUND_OUTPUTS,
  automaticInputLabel,
  automaticSoundLabel,
  frameSoundInputs,
  frameSoundOutputs,
  inputGainLabel,
  inputGainOf,
  inputRouteOf,
  soundInputChoices,
  soundOutputChoices,
  soundRouteOf,
  volumeOf,
  wholeSoundRoute,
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

  it("holds the gain to -12..24 dB, 0 when unset, and says it with its sign", () => {
    expect(inputGainOf(undefined)).toBe(0);
    expect(inputGainOf("6")).toBe(6);
    expect(inputGainOf(-30)).toBe(-12);
    expect(inputGainOf(40)).toBe(24);
    expect(inputGainOf(2.6)).toBe(3);
    expect([6, 0, -3].map(inputGainLabel)).toEqual(["+6 dB", "0 dB", "-3 dB"]);
  });

  it("reads the inputs from either plane, offers them, and sends the route whole", () => {
    const mic = { id: "alsa:Mic", kind: "usb", name: "USB microphone", present: true, record: true, other: 1 };
    expect(frameSoundInputs({ hardware: { soundInputs: [mic, mic] } })).toEqual([
      { id: "alsa:Mic", kind: "usb", name: "USB microphone", present: true, record: true },
    ]);
    expect(frameSoundInputs({ sound: { inputs: [{ id: "pdm", kind: "pdm" }] } })).toEqual([
      { id: "pdm", kind: "pdm", name: "pdm", present: true },
    ]);
    expect(frameSoundInputs({ hardware: {} })).toEqual([]);
    // No usual inputs to fall back on: a frame that said none hears nothing.
    expect(soundInputChoices([], "")).toEqual([{ value: "", label: "Automatic" }]);
    expect(soundInputChoices([{ ...mic, present: false }], "alsa:gone")).toEqual([
      { value: "", label: "Automatic" },
      { value: "alsa:Mic", label: "USB microphone (not connected)" },
      { value: "alsa:gone", label: "alsa:gone (not seen)" },
    ]);
    expect(automaticInputLabel([mic], "record", "")).toBe("Automatic (now USB microphone)");
    expect(automaticInputLabel([mic], "voice", "")).toBe("Automatic");
    expect(inputRouteOf({ media: "x", record: "alsa:Mic" })).toEqual({ record: "alsa:Mic", voice: "" });
    expect(wholeSoundRoute({ media: "", feedback: "" }, { record: "", voice: "" })).toEqual({ media: "", feedback: "" });
    expect(wholeSoundRoute({ media: "a", feedback: "" }, { record: "", voice: "pdm" })).toEqual({
      media: "a",
      feedback: "",
      voice: "pdm",
    });
  });
});
