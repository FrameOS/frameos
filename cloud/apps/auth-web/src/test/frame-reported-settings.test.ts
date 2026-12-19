import { describe, expect, it } from "vitest";
import { settingsWithReported } from "../lib/frames";

describe("settingsWithReported", () => {
  it("takes the frame's rotation and scale, keeping the rest", () => {
    expect(settingsWithReported({ scaling_mode: "cover" }, { rotate: 90 })).toEqual({ scaling_mode: "cover", rotate: 90 });
    // A stored `interval` (from before frames lost theirs) is not carried on.
    expect(settingsWithReported({ interval: 60 }, { rotate: 90 })).toEqual({ rotate: 90 });
    expect(settingsWithReported({ rotate: 0 }, { rotate: 270, renderScale: 1.5 })).toEqual({
      rotate: 270,
      render_scale: 1.5,
    });
    expect(settingsWithReported(null, { rotate: 180 })).toEqual({ rotate: 180 });
    expect(settingsWithReported({ render_scale: 2 }, { renderScale: 0 })).toEqual({ render_scale: 0 });
  });

  it("has nothing to change when they agree, or a key never set is the default", () => {
    expect(settingsWithReported({ rotate: 90, render_scale: 2 }, { rotate: 90, renderScale: 2 })).toBeUndefined();
    expect(settingsWithReported({}, { rotate: 0, renderScale: 0 })).toBeUndefined();
  });

  it("takes the tap and click sounds set on the frame page; normal is the default", () => {
    expect(settingsWithReported({ rotate: 90 }, { clickSounds: "silent" })).toEqual({ rotate: 90, click_sounds: "silent" });
    expect(settingsWithReported({ click_sounds: "silent" }, { clickSounds: "normal" })).toEqual({ click_sounds: "normal" });
    expect(settingsWithReported({}, { clickSounds: "normal" })).toBeUndefined();
    expect(settingsWithReported({}, { clickSounds: "loud" })).toBeUndefined();
  });

  it("takes how long a tap keeps the frame up, set on the frame page; 300 s is the default", () => {
    expect(settingsWithReported({ rotate: 90 }, { awakeAfterInputSeconds: 60 })).toEqual({
      rotate: 90,
      awake_after_input_seconds: 60,
    });
    expect(settingsWithReported({ awake_after_input_seconds: 60 }, { awakeAfterInputSeconds: 0 })).toEqual({
      awake_after_input_seconds: 0,
    });
    expect(settingsWithReported({}, { awakeAfterInputSeconds: 300 })).toBeUndefined();
    expect(settingsWithReported({}, { awakeAfterInputSeconds: 3601 })).toBeUndefined();
    expect(settingsWithReported({}, { awakeAfterInputSeconds: 1.5 })).toBeUndefined();
  });

  it("takes the sleep mark set on the frame page; on is the default", () => {
    expect(settingsWithReported({ rotate: 90 }, { sleepMark: false })).toEqual({ rotate: 90, sleep_mark: false });
    expect(settingsWithReported({ sleep_mark: false }, { sleepMark: true })).toEqual({ sleep_mark: true });
    expect(settingsWithReported({}, { sleepMark: true })).toBeUndefined();
    expect(settingsWithReported({}, { sleepMark: "off" })).toBeUndefined();
  });

  it("takes the glass's brightness set on the frame page; 100 % is the default", () => {
    expect(settingsWithReported({ rotate: 90 }, { brightness: 40 })).toEqual({ rotate: 90, brightness: 40 });
    expect(settingsWithReported({ brightness: 40 }, { brightness: 100 })).toEqual({ brightness: 100 });
    expect(settingsWithReported({}, { brightness: 100 })).toBeUndefined();
    expect(settingsWithReported({}, { brightness: 4 })).toBeUndefined();
  });

  it("takes auto-rotate set on the frame page; off is the default", () => {
    expect(settingsWithReported({ rotate: 90 }, { autoRotate: true })).toEqual({ rotate: 90, auto_rotate: true });
    expect(settingsWithReported({ auto_rotate: true }, { autoRotate: false })).toEqual({ auto_rotate: false });
    expect(settingsWithReported({}, { autoRotate: false })).toBeUndefined();
    expect(settingsWithReported({}, { autoRotate: "on" })).toBeUndefined();
  });

  it("takes the e-paper waveform and its options set on the frame page; stock and none are the defaults", () => {
    expect(settingsWithReported({ rotate: 90 }, { epaperWaveform: "fastwave" })).toEqual({
      rotate: 90,
      epaper_waveform: "fastwave",
    });
    expect(settingsWithReported({ epaper_waveform: "fastwave" }, { epaperWaveform: "stock" })).toEqual({
      epaper_waveform: "stock",
    });
    expect(settingsWithReported({}, { epaperWaveform: "stock" })).toBeUndefined();
    expect(settingsWithReported({}, { epaperWaveform: "turbo" })).toBeUndefined();

    // The options are text: taken as reported, never read for their pairs.
    expect(
      settingsWithReported({ epaper_waveform: "fastwave" }, { epaperWaveformOptions: "stock_every=100 stock_quiet_ms=1000" }),
    ).toEqual({ epaper_waveform: "fastwave", epaper_waveform_options: "stock_every=100 stock_quiet_ms=1000" });
    expect(settingsWithReported({}, { epaperWaveformOptions: "made_up=1 and words" })).toEqual({
      epaper_waveform_options: "made_up=1 and words",
    });
    // Cleared on the frame: the mirror follows.
    expect(settingsWithReported({ epaper_waveform_options: "stock_every=100" }, { epaperWaveformOptions: "" })).toEqual({
      epaper_waveform_options: "",
    });
    expect(
      settingsWithReported({ epaper_waveform_options: "stock_every=100" }, { epaperWaveformOptions: "stock_every=100" }),
    ).toBeUndefined();
    expect(settingsWithReported({}, { epaperWaveformOptions: "" })).toBeUndefined();
    // Longer than the contract's 128 characters, or no text: not taken.
    expect(settingsWithReported({}, { epaperWaveformOptions: "x".repeat(129) })).toBeUndefined();
    expect(settingsWithReported({}, { epaperWaveformOptions: 100 })).toBeUndefined();
  });

  it("takes the volume and the mute moved at the frame; 100 and unmuted are the defaults", () => {
    expect(settingsWithReported({ rotate: 90 }, { volume: 40, muted: true })).toEqual({ rotate: 90, volume: 40, muted: true });
    expect(settingsWithReported({ volume: 40, muted: true }, { volume: 100, muted: false })).toEqual({
      volume: 100,
      muted: false,
    });
    expect(settingsWithReported({}, { volume: 100, muted: false })).toBeUndefined();
    expect(settingsWithReported({ volume: 0 }, { volume: 0 })).toBeUndefined();
    expect(settingsWithReported({}, { volume: 101 })).toBeUndefined();
    expect(settingsWithReported({}, { volume: 40.5 })).toBeUndefined();
    expect(settingsWithReported({}, { muted: "yes" })).toBeUndefined();
  });

  it("takes where a Pi sends each kind of sound, key by key; automatic is the default", () => {
    // The outputs it chooses from are a report: they stay in `hardware`.
    const soundOutputs = [{ id: "alsa:vc4hdmi0", kind: "hdmi", name: "HDMI 1", present: true, media: true }];
    expect(settingsWithReported({}, { soundRoute: { media: "alsa:vc4hdmi0", feedback: "" }, soundOutputs })).toEqual({
      sound_route: { media: "alsa:vc4hdmi0", feedback: "" },
    });
    expect(
      settingsWithReported({ sound_route: { media: "alsa:vc4hdmi0", feedback: "" } }, { soundRoute: { feedback: "", media: "alsa:vc4hdmi0" } }),
    ).toBeUndefined();
    expect(settingsWithReported({}, { soundRoute: { feedback: "", media: "" } })).toBeUndefined();
    expect(settingsWithReported({ sound_route: { media: "alsa:vc4hdmi0" } }, { soundRoute: { media: "", feedback: "" } })).toEqual({
      sound_route: { media: "", feedback: "" },
    });
    expect(settingsWithReported({}, { soundRoute: { media: "x".repeat(65) } })).toBeUndefined();
    expect(settingsWithReported({}, { soundRoute: "alsa:vc4hdmi0" })).toBeUndefined();
  });

  it("takes the input a Pi records and hears the voice chat from, and the microphone's switch and gain", () => {
    // A frame reports only the kinds chosen: one it leaves out is automatic.
    expect(
      settingsWithReported({ sound_route: { media: "alsa:vc4hdmi0", feedback: "" } }, { soundRoute: { media: "alsa:vc4hdmi0" } }),
    ).toBeUndefined();
    expect(settingsWithReported({}, { soundRoute: { record: "alsa:Mic" } })).toEqual({ sound_route: { record: "alsa:Mic" } });
    expect(
      settingsWithReported(
        { sound_route: { media: "", feedback: "", record: "alsa:Mic", voice: "" } },
        { soundRoute: { media: "", record: "" } },
      ),
    ).toEqual({ sound_route: { media: "", record: "" } });
    expect(settingsWithReported({}, { microphoneOff: false, inputGain: 0 })).toBeUndefined();
    expect(settingsWithReported({}, { microphoneOff: true, inputGain: 6 })).toEqual({ microphone_off: true, input_gain: 6 });
    expect(settingsWithReported({}, { inputGain: 30 })).toBeUndefined();
  });

  it("ignores a report without them, as older firmware's, and nonsense", () => {
    expect(settingsWithReported({ rotate: 90 }, { platform: "esp32" })).toBeUndefined();
    expect(settingsWithReported({ rotate: 90 }, { rotate: 45 })).toBeUndefined();
    expect(settingsWithReported({ rotate: 90 }, { rotate: "90" })).toBeUndefined();
    expect(settingsWithReported({ render_scale: 1 }, { renderScale: 9 })).toBeUndefined();
    expect(settingsWithReported({ rotate: 90 }, null)).toBeUndefined();
  });
});
