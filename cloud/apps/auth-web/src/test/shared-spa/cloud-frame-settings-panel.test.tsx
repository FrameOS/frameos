// @vitest-environment jsdom
//
// The per-frame Settings panel, rendered as the cloud fleet UI renders it.
//
// workspace-surfaces.test.ts pins which sections the NAV offers; this mounts
// the real panel, because the panel gates its own JSX and a nav that offers
// nothing is no help if the form underneath still draws twenty editable
// fields. That was the bug: a cloud-managed Linux frame rendered nearly the
// whole self-hosted form — display driver, network, mountpoints, palette,
// GPIO, log paths — none of which the cloud can save. `set_settings` refuses
// the WHOLE push on a key the device does not know, so those fields could
// never be made to work by typing harder; they silently dropped what you
// typed, or took the rest of the push down with them.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initKea } from "../../../../../../frontend/src/initKea";
import { BindLogic } from "../../../../../../frontend/node_modules/kea";
import { frameLogic } from "../../../../../../frontend/src/scenes/frame/frameLogic";
import { framesModel } from "../../../../../../frontend/src/models/framesModel";
import { FrameSettings } from "../../../../../../frontend/src/scenes/frame/panels/FrameSettings/FrameSettings";
import {
  cloudFrameSettingKeys,
  displayDriverCloudFrameSettingKeys,
  displayDriverCloudFrameSettingsMinVersion,
  extendedCloudFrameSettingKeys,
  extendedCloudFrameSettingsMinVersion,
  hardwareCloudFrameSettingsMinVersion,
  picoCloudFrameSettingKeys,
  renderScaleCloudFrameSettingKeys,
} from "../../../../../../frontend/src/utils/cloudFrameSettings";
import { pushCloudFrameSettings } from "../../../../../../frontend/src/utils/cloudFrameApi";
import { cloudFramesContract } from "../../lib/cloud-frames-contract.gen";
import type { FrameType } from "../../../../../../frontend/src/types";

const fetchMock = vi.fn<typeof fetch>();

function cloudFrame(
  platform: string,
  frameosVersion: string | null = extendedCloudFrameSettingsMinVersion,
  device?: string,
  hardware: Partial<NonNullable<FrameType["hardware"]>> = {},
): FrameType {
  return {
    id: 1 as unknown as FrameType["id"],
    project_id: 1,
    name: `Frame on ${platform}`,
    managed_by: "cloud",
    frameos_version: frameosVersion,
    hardware: { platform, width: 800, height: 480, ...(device ? { device } : {}), ...hardware },
    frame_host: "",
    frame_port: 8787,
    frame_access_key: "",
    frame_access: "private",
    ssh_port: 22,
    server_port: 8989,
    status: "active",
    interval: 300,
    metrics_interval: 60,
    rotate: 0,
    scaling_mode: "contain",
    timezone: "Europe/Brussels",
    debug: false,
  } as unknown as FrameType;
}

type CloudTestWindow = Window & {
  FRAMEOS_APP_CONFIG?: { cloudMode: boolean };
  FRAMEOS_EMBEDDED_NO_BACKEND?: boolean;
};
const testWindow = window as CloudTestWindow;

beforeEach(() => {
  testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true };
  testWindow.FRAMEOS_EMBEDDED_NO_BACKEND = true;
  document.body.innerHTML = '<div id="popper"></div><div id="root"></div>';
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(Response.json({ frames: [] }));
  vi.stubGlobal("fetch", fetchMock);
  initKea();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete testWindow.FRAMEOS_APP_CONFIG;
  delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
});

function renderPanel(frame: FrameType) {
  // The panel reads frameLogic from context, exactly as FrameWorkspace binds
  // it — mounting it standalone would key on nothing.
  framesModel.mount();
  framesModel.actions.loadFramesSuccess({ [String(frame.id)]: frame });
  return render(
    <BindLogic logic={frameLogic} props={{ frameId: frame.id }}>
      <FrameSettings />
    </BindLogic>,
  );
}

/**
 * Every `name=` the panel put on a form control. Switches render as a
 * <button name=…> (components/Switch wraps headlessui), so buttons carrying a
 * name count too — `debug` is one, and a selector that missed it would let the
 * panel quietly stop offering a setting the device does accept.
 */
function renderedFieldNames(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      "input[name], select[name], textarea[name], button[name]",
    ),
  )
    .map((element) => element.getAttribute("name") ?? "")
    .filter((name) => name.length > 0 && name !== "_noop");
}

/**
 * The form-control names the extended batch's shared field blocks render.
 * Structured keys (control_code, error_behavior, timezone_updater) render
 * their sub-fields, so the name on the wire is not the name on the control —
 * this maps each rendered name back to the top-level setting it feeds.
 */
const extendedFieldNames: Record<string, (typeof extendedCloudFrameSettingKeys)[number]> = {
  flip: "flip",
  metrics_interval: "metrics_interval",
  max_http_response_bytes: "max_http_response_bytes",
  save_assets: "save_assets",
  "error_behavior.mode": "error_behavior",
  "error_behavior.retry_seconds": "error_behavior",
  "error_behavior.silent_retry_seconds": "error_behavior",
  "error_behavior.silent_retry_forever": "error_behavior",
  "error_behavior.silent_window_minutes": "error_behavior",
  "error_behavior.show_error_retry_seconds": "error_behavior",
  // <Group name="control_code">: enabled, position, size, padding, offsetX,
  // offsetY, qrCodeColor, backgroundColor — all but `enabled` render only
  // once the code is enabled.
  enabled: "control_code",
  position: "control_code",
  size: "control_code",
  padding: "control_code",
  offsetX: "control_code",
  offsetY: "control_code",
  qrCodeColor: "control_code",
  backgroundColor: "control_code",
  // <Group name="input_settings"> (the input batch, 2026.9.23).
  keyboardLayout: "input_settings",
  grabKeyboard: "input_settings",
};

/**
 * timezone_updater's controls carry no form name (a render-prop Switch and a
 * hand-wired hour input), so its presence is read off its label.
 */
function extendedSettingsCovered(): Set<string> {
  const covered = new Set<string>(
    renderedFieldNames().map((name) => extendedFieldNames[name]).filter(Boolean),
  );
  if (screen.queryByText("Update timezone data")) {
    covered.add("timezone_updater");
  }
  return covered;
}

describe("the Settings panel on a cloud-managed Linux frame", () => {
  it("renders an editable field only for settings the cloud can save", () => {
    renderPanel(cloudFrame("raspberry-pi-64"));

    const rendered = new Set(renderedFieldNames());
    const saveable = new Set<string>([
      ...cloudFrameSettingKeys,
      ...Object.keys(extendedFieldNames),
      ...displayDriverCloudFrameSettingKeys,
      // Disabled with the reason below its floor, like the batches above.
      ...renderScaleCloudFrameSettingKeys,
    ]);
    const unsaveable = [...rendered].filter((name) => !saveable.has(name));

    expect(
      unsaveable,
      "these fields are editable on a cloud frame but cannot be pushed to it",
    ).toEqual([]);
  });

  it("offers the hardware batch the reported panel can use, on firmware that knows it", () => {
    // A Spectra-6 Inky: a palette to edit and a fixed button map to show;
    // no partial refresh (that panel cannot do one).
    renderPanel(cloudFrame("raspberry-pi-64", "2026.8.31", "pimoroni.inky_impression_13"));
    const paletteSelect = document.querySelector<HTMLSelectElement>('select[name="palette"]');
    expect(paletteSelect, "the palette editor is missing").toBeTruthy();
    expect(paletteSelect?.matches(":disabled")).toBe(false);
    expect(screen.getByText("Configured")).toBeTruthy();
    expect(screen.queryByText("Partial refresh")).toBeNull();
    expect(screen.getByText(/restarts FrameOS on the frame/i)).toBeTruthy();
    cleanup();

    // A 7.5" V2: partial refresh, editable buttons, no palette.
    renderPanel(cloudFrame("raspberry-pi-64", "2026.8.31", "waveshare.EPD_7in5_V2"));
    expect(screen.getByText("Partial refresh")).toBeTruthy();
    expect(document.querySelector('select[name="palette"]')).toBeNull();
    expect(screen.getByText("Add button")).toBeTruthy();
  });

  it("disables (never hides) the hardware batch below its own floor", () => {
    renderPanel(cloudFrame("raspberry-pi-64", "2026.8.30", "pimoroni.inky_impression_13"));
    const paletteSelect = document.querySelector<HTMLSelectElement>('select[name="palette"]');
    expect(paletteSelect, "the field is hidden rather than disabled").toBeTruthy();
    expect(paletteSelect?.matches(":disabled")).toBe(true);
    expect(
      screen.getByText(new RegExp(`need FrameOS ${hardwareCloudFrameSettingsMinVersion.replaceAll(".", "\\.")} or newer`)),
    ).toBeTruthy();
    // The 2026.8.30 batch right next to it stays editable.
    const flip = document.querySelector<HTMLSelectElement>('select[name="flip"]');
    expect(flip?.matches(":disabled")).toBe(false);
  });

  it("still offers the settings the device does accept, but the interval", () => {
    renderPanel(cloudFrame("raspberry-pi-64"));

    const rendered = new Set(renderedFieldNames());
    // `interval` stays on the wire for older firmware and the API, but a
    // frame renders on its scene's refresh interval: no field offers it.
    expect(rendered.has("interval")).toBe(false);
    for (const key of cloudFrameSettingKeys.filter((key) => key !== "interval")) {
      expect(rendered.has(key), `${key} is saveable but the panel omits it`).toBe(
        true,
      );
    }
  });

  it("offers every extended setting on firmware that knows the batch", () => {
    renderPanel(cloudFrame("raspberry-pi-64", "2026.9.1"));

    const covered = extendedSettingsCovered();
    for (const key of extendedCloudFrameSettingKeys) {
      expect(covered.has(key), `${key} is saveable but the panel omits it`).toBe(true);
    }
    // Enabled, not just present.
    const flip = document.querySelector<HTMLSelectElement>('select[name="flip"]');
    expect(flip?.matches(":disabled")).toBe(false);
  });

  it("disables (never hides) the extended settings on older firmware, and says why", () => {
    renderPanel(cloudFrame("raspberry-pi-64", "2026.8.21"));

    // Older firmware refuses the WHOLE push on the first key it does not
    // know, so the fields must not be editable — but they stay on the page
    // with the reason, the same disabled-with-explanation rule the esp32
    // profile follows for missing capabilities.
    const flip = document.querySelector<HTMLSelectElement>('select[name="flip"]');
    expect(flip, "the field is hidden rather than disabled").toBeTruthy();
    expect(flip?.matches(":disabled")).toBe(true);
    expect(
      screen.getByText(new RegExp(`need FrameOS ${extendedCloudFrameSettingsMinVersion.replaceAll(".", "\\.")} or newer`)),
    ).toBeTruthy();
    // The base six stay editable regardless.
    const name = document.querySelector<HTMLInputElement>('input[name="name"]');
    expect(name?.matches(":disabled")).toBe(false);
  });

  it("treats a frame that never reported a version as not yet supporting the batch", () => {
    renderPanel(cloudFrame("raspberry-pi-64", null));

    const flip = document.querySelector<HTMLSelectElement>('select[name="flip"]');
    expect(flip?.matches(":disabled")).toBe(true);
    // Every gated batch says so — the extended one, the hardware one, the
    // display driver, the input batch, the colours batch, the button
    // actions (the frame's event map), the scale, the frame page switch and
    // the sound.
    expect(screen.getAllByText(/once the frame connects and reports its version/i).length).toBe(9);
  });

  it("sets the volume, the mute and where each kind of sound goes, on firmware that has them (docs/audio.md)", () => {
    const outputs = [
      { id: "alsa:vc4hdmi0", kind: "hdmi", name: "HDMI 1", present: true, media: true, feedback: true },
      { id: "alsa:vc4hdmi1", kind: "hdmi", name: "HDMI 2", present: false },
      { id: "alsa:Device", kind: "usb", name: "USB Audio", present: true },
    ];
    const pi = cloudFrame("raspberry-pi-64", "2026.12.7", undefined, { volume: 60, muted: false, soundOutputs: outputs });
    renderPanel(pi);
    expect(screen.getByRole("heading", { name: "Sound" })).toBeTruthy();
    const slider = screen.getByTestId("volume-slider") as HTMLInputElement;
    expect(slider.value).toBe("60");
    expect(slider.matches(":disabled")).toBe(false);
    fireEvent.change(slider, { target: { value: "35" } });
    expect(frameLogic({ frameId: pi.id }).values.frameForm.volume).toBe(35);
    // Automatic says what it picks now; an output not there now says so.
    const media = screen.getByText("Media plays on").closest("div")!.querySelector("select")!;
    const labels = Array.from(media.querySelectorAll("option")).map((option) => option.textContent);
    expect(labels).toEqual(["Automatic (now HDMI 1)", "HDMI 1", "HDMI 2 (not connected)", "USB Audio"]);
    fireEvent.change(media, { target: { value: "alsa:Device" } });
    expect(frameLogic({ frameId: pi.id }).values.frameForm.sound_route).toEqual({ media: "alsa:Device", feedback: "" });
    cleanup();

    // Below the floor: drawn, disabled, and says why.
    renderPanel(cloudFrame("raspberry-pi-64", "2026.12.6"));
    expect((screen.getByTestId("volume-slider") as HTMLInputElement).matches(":disabled")).toBe(true);
    expect(screen.getByText(/The volume needs FrameOS 2026\.12\.7 or newer/)).toBeTruthy();
    cleanup();

    // An ESP32 that makes sounds gets the volume and the mute, and no outputs to pick.
    renderPanel(cloudFrame("esp32-s3", "2026.12.7", undefined, { sounds: true }));
    expect(screen.getByRole("heading", { name: "Sound" })).toBeTruthy();
    expect(screen.queryByText("Media plays on")).toBeNull();
    cleanup();

    // One that makes none draws no Sound at all.
    renderPanel(cloudFrame("esp32-s3", "2026.12.7", undefined, { sounds: false }));
    expect(screen.queryByRole("heading", { name: "Sound" })).toBeNull();
  });

  it("sets the microphone's switch and gain, and on a Pi the input that hears (docs/audio.md \"Inputs\")", () => {
    const soundInputs = [
      { id: "alsa:Mic", kind: "usb", name: "USB microphone", present: true, record: true, voice: true },
      { id: "alsa:hat", kind: "i2s", name: "Mic HAT", present: true },
    ];
    const pi = cloudFrame("raspberry-pi-64", "2026.12.7", undefined, {
      soundRoute: { media: "alsa:vc4hdmi0" },
      soundInputs,
      microphoneOff: false,
      inputGain: 3,
    });
    renderPanel(pi);
    expect((screen.getByTestId("input-gain-slider") as HTMLInputElement).value).toBe("3");
    fireEvent.change(screen.getByTestId("input-gain-slider"), { target: { value: "-12" } });
    expect(frameLogic({ frameId: pi.id }).values.frameForm.input_gain).toBe(-12);
    const voice = screen.getByText("Voice chat hears").closest("div")!.querySelector("select")!;
    expect(Array.from(voice.querySelectorAll("option")).map((option) => option.textContent)).toEqual([
      "Automatic (now USB microphone)",
      "USB microphone",
      "Mic HAT",
    ]);
    fireEvent.change(voice, { target: { value: "alsa:hat" } });
    // The route goes whole: the output chosen stays beside the input.
    expect(frameLogic({ frameId: pi.id }).values.frameForm.sound_route).toEqual({
      media: "alsa:vc4hdmi0",
      feedback: "",
      voice: "alsa:hat",
    });
    const off = screen.getByText("Microphone off").closest("div")!.parentElement!.querySelector('[role="switch"]')!;
    fireEvent.click(off);
    expect(frameLogic({ frameId: pi.id }).values.frameForm.microphone_off).toBe(true);
    cleanup();

    // A Pi that hears nothing has no microphone to set.
    renderPanel(cloudFrame("raspberry-pi-64", "2026.12.7", undefined, { soundInputs: [] }));
    expect(screen.queryByText("Microphone off")).toBeNull();
    cleanup();

    // Below the floor: drawn, disabled, and says why.
    renderPanel(cloudFrame("raspberry-pi-64", "2026.12.6", undefined, { soundInputs }));
    expect((screen.getByTestId("input-gain-slider") as HTMLInputElement).matches(":disabled")).toBe(true);
    expect(screen.getByText(/The microphone's settings need FrameOS 2026\.12\.7 or newer/)).toBeTruthy();
    cleanup();

    // An ESP32 with a microphone: the switch and the gain, no input to pick,
    // even on a board that makes no sound.
    renderPanel(cloudFrame("esp32-s3", "2026.12.7", undefined, { sounds: false, microphone: true }));
    expect(screen.getByRole("heading", { name: "Sound" })).toBeTruthy();
    expect(screen.getByText("Microphone off")).toBeTruthy();
    expect(screen.queryByTestId("volume-slider")).toBeNull();
    expect(screen.queryByText("Record from")).toBeNull();
  });

  it("offers the display driver on firmware that takes it, showing the one the frame reports", () => {
    renderPanel(cloudFrame("raspberry-pi-32", displayDriverCloudFrameSettingsMinVersion, "framebuffer"));
    const driver = document.querySelector<HTMLSelectElement>('select[name="device"]');
    expect(driver, "the display driver field is missing").toBeTruthy();
    expect(driver?.matches(":disabled")).toBe(false);
    expect(driver?.value).toBe("framebuffer");
    const options = Array.from(driver?.querySelectorAll("option") ?? []).map((option) => option.value);
    expect(options).toContain("pimoroni.hyperpixel4sq_touch");
    // Its upload URL is not a setting the cloud can push, nor a Samsung
    // EMDX display's address and PIN.
    expect(options).not.toContain("http.upload");
    expect(options).not.toContain("samsung.em32dx");
    expect(options).not.toContain("samsung.em13dx");
  });

  it("disables (never hides) the display driver below its floor, and says why", () => {
    renderPanel(cloudFrame("raspberry-pi-32", "2026.9.21", "framebuffer"));
    const driver = document.querySelector<HTMLSelectElement>('select[name="device"]');
    expect(driver, "the field is hidden rather than disabled").toBeTruthy();
    expect(driver?.matches(":disabled")).toBe(true);
    expect(screen.getByText(/Changing the display driver needs FrameOS 2026\.9\.22 or newer/)).toBeTruthy();
  });

  it("offers the account's SSH keys, which go on the SD cards it builds", () => {
    // Regression: commit 97c8c750 swept this section into the panel's
    // `!cloudProfile` branch, so it stopped rendering for every cloud frame
    // while the settings nav kept offering a link to its anchor. Nothing
    // caught it — the gating was forty nested ternaries deep. The panel's
    // surfaces are now a table (frameSettingsSurface.ts) checked against that
    // nav list by frame-settings-surface.test.ts.
    renderPanel(cloudFrame("raspberry-pi-64"));

    expect(screen.getByText("SSH keys")).toBeTruthy();
    expect(document.getElementById("frame-settings-ssh")).toBeTruthy();
  });

  it("says who owns everything it is not showing", () => {
    renderPanel(cloudFrame("raspberry-pi-64"));

    // Hiding a section silently is its own kind of dishonest — "where did the
    // display driver go" needs an answer on the page.
    expect(
      screen.getByText(/owned by the device and configured on the frame itself/i),
    ).toBeTruthy();
  });

  it("draws none of the sections the device owns", () => {
    renderPanel(cloudFrame("raspberry-pi-64"));

    for (const heading of [
      "Device settings",
      "Network",
      "Mountpoints",
      "Palette",
      "Assets",
      "Logs",
      "Reboot",
      // Power belongs to the ESP32 profile alone: the Pi runtime's allowlist
      // has no power keys, so pushing them would refuse the whole save. Its
      // controls carry no form `name`, so only a heading check catches it —
      // which is how it slipped through the first version of this file.
      "Power",
    ]) {
      expect(
        screen.queryByText(heading),
        `${heading} is not something the cloud can change`,
      ).toBeNull();
    }
  });
});

describe("the Settings panel on a cloud-managed ESP32", () => {
  it("keeps Power, which only its firmware consumes", () => {
    renderPanel(cloudFrame("esp32-s3"));

    expect(screen.getByRole("heading", { name: "Power" })).toBeTruthy();
  });

  it("offers the sleep mark only where a sleeping panel draws one, and pushes it off", () => {
    const sticky = (frameosVersion: string, fields: Partial<FrameType> = {}) =>
      ({ ...cloudFrame("esp32-s3", frameosVersion, "EPD_3in97"), deep_sleep_on_battery: true, ...fields }) as FrameType;

    // A panel whose only refresh is a slow full one never draws a moon.
    renderPanel({ ...sticky("2026.12.3"), hardware: { platform: "esp32-s3", device: "EPD_7in3e" } } as FrameType);
    expect(screen.getByText("Between renders")).toBeTruthy();
    expect(screen.queryByText("Sleep mark")).toBeNull();
    cleanup();

    // Nor does a frame that never sleeps.
    renderPanel(sticky("2026.12.3", { deep_sleep_on_battery: false }));
    expect(screen.queryByText("Sleep mark")).toBeNull();
    cleanup();

    // Firmware from before the key refuses the whole push on it. The switch
    // carries its label twice, the first inside the button for a screen reader.
    const toggle = () => screen.getAllByText("On: a moon shows while it sleeps")[0]!.closest("button")!;
    renderPanel(sticky("2026.12.2"));
    expect(toggle().matches(":disabled")).toBe(true);
    cleanup();

    renderPanel(sticky("2026.12.3"));
    expect(toggle().matches(":disabled")).toBe(false);
    fireEvent.click(toggle());
    expect(screen.getAllByText("Off: only the picture").length).toBeGreaterThan(0);
    expect(frameLogic({ frameId: sticky("2026.12.3").id }).values.frameForm.sleep_mark).toBe(false);
  });

  it("offers the types of the 7.5\" B's partial refresh, on the panel that has it", () => {
    const board = (frameosVersion: string, device = "EPD_7in5b_V2") => cloudFrame("esp32", frameosVersion, device);
    const field = () => screen.getByText("Partial refresh").closest("fieldset")!;
    const select = () => field().querySelector("select")!;

    renderPanel(board("2026.12.10", "EPD_7in5_V2"));
    expect(screen.queryByText("Partial refresh")).toBeNull();
    cleanup();

    // Firmware from before the key refuses the whole push on it.
    renderPanel(board("2026.12.9"));
    expect(field().disabled).toBe(true);
    cleanup();

    renderPanel(board("2026.12.10"));
    expect(field().disabled).toBe(false);
    expect(select().value).toBe("auto");
    expect([...select().options].map((option) => option.value)).toEqual(
      cloudFramesContract.settings.partial_refresh.rule.enum,
    );
    fireEvent.change(select(), { target: { value: "type2" } });
    expect(frameLogic({ frameId: board("2026.12.10").id }).values.frameForm.partial_refresh).toBe("type2");
    cleanup();

    // A backend keeps it in device_config, and what else is there stays, a
    // Pi's own switch too.
    delete testWindow.FRAMEOS_APP_CONFIG;
    const own = {
      ...board("2026.12.10"),
      id: 2,
      managed_by: undefined,
      mode: "embedded",
      device: "waveshare.EPD_7in5b_V2",
      embedded: { platform: "esp32" },
      device_config: { deepSleep: false, partial: false },
    } as unknown as FrameType;
    renderPanel(own);
    expect(select().value).toBe("auto");
    fireEvent.change(select(), { target: { value: "off" } });
    expect(frameLogic({ frameId: own.id }).values.frameForm.device_config).toEqual({
      deepSleep: false,
      partial: false,
      partialRefresh: "off",
    });
  });

  it("offers a USB disk's Samsung display on the network, on firmware that knows it", () => {
    // docs/usb-disk.md "The display on the network" (2026.12.7): how the
    // pictures go, the display's address, PIN and network standby.
    const board = (frameosVersion: string, fields: Partial<FrameType> = {}) =>
      ({ ...cloudFrame("esp32-s3", frameosVersion, "USB_DISK", { panel: "USB_DISK" }), ...fields }) as FrameType;
    const emdxFields = ["picture_via", "emdx_host", "emdx_pin", "emdx_standby"];

    renderPanel(board("2026.12.7"));
    expect(screen.getByRole("heading", { name: "Samsung display" })).toBeTruthy();
    for (const name of emdxFields) {
      expect(renderedFieldNames()).toContain(name);
    }
    expect(document.querySelector('input[name="emdx_pin"]')?.getAttribute("type")).toBe("password");
    // As a stick, the stick's own settings show beside them.
    expect(renderedFieldNames()).toContain("usb_folder");
    cleanup();

    // Over the network there is no stick: no folder, file or replug.
    renderPanel(board("2026.12.7", { picture_via: "network" }));
    expect(renderedFieldNames()).not.toContain("usb_folder");
    expect(renderedFieldNames()).not.toContain("usb_replug_ms");
    expect(renderedFieldNames()).toContain("usb_inks");
    cleanup();

    // Firmware from before the keys refuses the whole push on them.
    renderPanel(board("2026.12.6"));
    expect(screen.getByText(/network settings need FrameOS 2026\.12\.7/)).toBeTruthy();
    expect((document.querySelector('input[name="emdx_host"]') as HTMLInputElement | null)?.matches(":disabled")).toBe(true);
    expect((document.querySelector('input[name="usb_folder"]') as HTMLInputElement | null)?.matches(":disabled")).toBe(false);
    cleanup();

    // An ESP32 that is no USB disk draws none of it.
    renderPanel(cloudFrame("esp32-s3", "2026.12.7"));
    expect(screen.queryByRole("heading", { name: "Samsung display" })).toBeNull();
  });

  it("offers no SSH keys: an ESP32 is flashed, not imaged", () => {
    renderPanel(cloudFrame("esp32-s3"));

    expect(screen.queryByText("SSH keys")).toBeNull();
  });

  it("keeps its narrower set: no Pi-only batch", () => {
    renderPanel(cloudFrame("esp32-s3"));

    const rendered = new Set(renderedFieldNames());
    // What the firmware's ws_handle_set_settings actually applies.
    expect(rendered.has("name")).toBe(true);
    // No frame interval: a frame renders on its scene's.
    expect(rendered.has("interval")).toBe(false);
    expect(rendered.has("rotate")).toBe(true);
    expect(rendered.has("scaling_mode")).toBe(true);
    // Time zone arrived in firmware 2026.8.34 (IANA name -> POSIX TZ rule):
    // offered, but disabled with the floor spelled out on older firmware.
    expect(rendered.has("timezone")).toBe(true);
    expect(document.querySelector('[name="timezone"]')?.matches(":disabled")).toBe(true);
    // The Pi/Linux extended batch: the firmware has no consumer for any of
    // it except the HTTP ceiling it learned in 2026.8.31 (its own gated
    // section below), and the route refuses the rest for esp32 frames.
    for (const name of Object.keys(extendedFieldNames)) {
      if (name === "max_http_response_bytes") continue;
      expect(rendered.has(name), `${name} has no consumer in the esp32 firmware`).toBe(false);
    }
    expect(screen.queryByText("QR Control Code")).toBeNull();
    expect(screen.queryByText("Global errors")).toBeNull();
    expect(screen.queryByText("Panel")).toBeNull();
  });

  it("knows a Spectra PhotoPainter fits by default, from the panel in its hardware report", () => {
    // The cloud fills no `device` for an ESP32: the panel name lives in the
    // enrollment report alone, as the bare waveshare key. Read from
    // `frame.device` the section found no palette and told the owner of a
    // six-ink panel that "this display shows full color".
    renderPanel(cloudFrame("esp32-s3", "2026.10.2", "EPD_7in3e"));
    expect(screen.getAllByText("Default (on for this panel)").length).toBeGreaterThan(0);
    expect(screen.queryByText("Default (off for this display)")).toBeNull();
    cleanup();

    // A grayscale panel dithers too, but the device leaves the fit off there.
    renderPanel(cloudFrame("esp32-s3", "2026.10.2", "EPD_4in26"));
    expect(screen.getAllByText("Default (off for this display)").length).toBeGreaterThan(0);
    expect(screen.queryByText("Default (on for this panel)")).toBeNull();
  });

  it("knows a USB disk whose display has Spectra 6's inks fits by default, from its usb_inks", () => {
    // The board reports the USB_DISK panel; what the display shows is the
    // frame's `usb_inks` (docs/usb-disk.md "Colors"). Left out of the panel
    // the section asked about, a Samsung EM32DX was told it was full color.
    renderPanel({
      ...cloudFrame("esp32-s3", "2026.12.2", "USB_DISK", { panel: "USB_DISK" }),
      usb_inks: "spectra6",
    } as FrameType);
    expect(screen.getAllByText("Default (on for this panel)").length).toBeGreaterThan(0);
    expect(screen.queryByText("Default (off for this display)")).toBeNull();
    cleanup();

    renderPanel({
      ...cloudFrame("esp32-s3", "2026.12.2", "USB_DISK", { panel: "USB_DISK" }),
      usb_inks: "rgb",
    } as FrameType);
    expect(screen.getAllByText("Default (off for this display)").length).toBeGreaterThan(0);
  });

  // docs/voice-chat.md "What the voice chat may do": the switch and the four
  // permission switches are drawn only on a frame with a microphone. One test
  // per frame: the panel is rendered whole each time, and five of them in one
  // test went past its 5 s on a loaded CI runner (#766, 2026-11-15).
  describe("draws the voice chat switch and what it may do only on a frame with a microphone", () => {
    const pinPlaceholders = () =>
      [...document.querySelectorAll<HTMLInputElement>("input[placeholder]")]
        .map((input) => input.placeholder)
        .filter((placeholder) => placeholder === "-1" || placeholder.endsWith("(board default)"));

    it("an E1004 has none: its pins say -1 and no voice chat control is drawn", () => {
      // An E1004 reports -1 for every pin: the pins field stays (a PDM
      // microphone on its J2 header is declared there) and says plainly what
      // empty means, "-1"; the switch and the permission switches are not
      // drawn, and Button actions does not offer Voice chat.
      renderPanel(
        cloudFrame("esp32-s3", "2026.10.20", "EPD_13in3e", {
          hardwarePreset: "seeed_reterminal_e1004",
          micClkPin: -1,
          micDataPin: -1,
          micPwrPin: -1,
          microphone: false,
          voiceChat: true,
        }),
      );
      expect(screen.queryByText("Microphone GPIO")).toBeTruthy();
      expect(pinPlaceholders()).toEqual(["-1", "-1", "-1"]);
      expect(screen.queryByText("Voice chat")).toBeNull();
      expect(screen.queryByText("Voice chat may")).toBeNull();
      expect(renderedFieldNames()).not.toContain("voice_create_scenes");
    });

    it("on older firmware that reports no pins, an E1004's preset has none", () => {
      renderPanel(cloudFrame("esp32-s3", "2026.10.19", "EPD_13in3e", { hardwarePreset: "seeed_reterminal_e1004" }));
      expect(pinPlaceholders()).toEqual(["-1", "-1", "-1"]);
      expect(screen.queryByText("Voice chat may")).toBeNull();
    });

    it("on older firmware, an E1002's preset has pins: the controls are drawn, disabled below the floor", () => {
      renderPanel(cloudFrame("esp32-s3", "2026.10.19", "EPD_7in3e", { hardwarePreset: "seeed_reterminal_e1002" }));
      expect(pinPlaceholders()).toEqual(["42 (board default)", "41 (board default)", "38 (board default)"]);
      expect(screen.queryByText("Voice chat may")).toBeTruthy();
      expect(document.querySelector('button[name="voice_use_scenes"]')?.matches(":disabled")).toBe(true);
    });

    it("an E1002 whose clock was set to -1 on its console has no microphone any more", () => {
      renderPanel(
        cloudFrame("esp32-s3", "2026.10.20", "EPD_7in3e", {
          hardwarePreset: "seeed_reterminal_e1002",
          micClkPin: -1,
          micDataPin: 41,
          micPwrPin: 38,
          microphone: false,
        }),
      );
      expect(pinPlaceholders()).toEqual(["-1", "41 (board default)", "38 (board default)"]);
      expect(screen.queryByText("Voice chat may")).toBeNull();
    });

    it("an E1002 that reports its pins draws the switch and the switches as the frame row has them", () => {
      // The defaults filled in by the cloud.
      const frame = cloudFrame("esp32-s3", "2026.10.20", "EPD_7in3e", {
        hardwarePreset: "seeed_reterminal_e1002",
        micClkPin: 42,
        micDataPin: 41,
        micPwrPin: 38,
        microphone: true,
        voiceChat: true,
      });
      renderPanel({
        ...frame,
        voice_permissions: { change_settings: true, create_scenes: false, use_albums: true, use_scenes: false },
      });
      expect(pinPlaceholders()).toEqual(["42 (board default)", "41 (board default)", "38 (board default)"]);
      expect(screen.getAllByText("Voice chat").length).toBeGreaterThan(0);
      expect(screen.getByText("Voice chat may")).toBeTruthy();
      expect(renderedFieldNames()).toEqual(
        expect.arrayContaining(["voice_change_settings", "voice_use_scenes", "voice_create_scenes", "voice_use_albums"]),
      );
      expect(
        screen.getAllByText("On: a spoken request can list your photo albums and play one on the frame").length,
      ).toBeGreaterThan(0);
      expect(screen.getAllByText("On: a spoken request can rotate the frame").length).toBeGreaterThan(0);
      expect(screen.getAllByText("Off: the installed scenes are left alone").length).toBeGreaterThan(0);
      expect(screen.getAllByText("Off: only the scenes already on the frame").length).toBeGreaterThan(0);
      // A flip edits the form's `voice_permissions` (its own route on save), not a device key.
      fireEvent.click(document.querySelector('button[name="voice_create_scenes"]')!);
      expect(screen.getAllByText("On: a spoken request can put a new scene on the frame as a preview: a picture, or a scene the AI builds or changes to order").length).toBeGreaterThan(0);
      expect(frameLogic({ frameId: frame.id }).values.frameForm.voice_permissions).toEqual({
        change_settings: true,
        create_scenes: true,
        use_albums: true,
        use_scenes: false,
      });
    });
  });

  it("shows the button map the frame reported, and edits start from it", () => {
    // A reTerminal E1004 provisioned over USB runs the three keys its
    // `set hardware` bundle gave it; the cloud never pushed a list, so the
    // form has none. The section used to show nothing but "Add button".
    const reported = [
      { pin: 3, label: "REFRESH" },
      { pin: 4, label: "LEFT" },
      { pin: 5, label: "RIGHT" },
    ];
    renderPanel(cloudFrame("esp32-s3", "2026.10.7", "EPD_13in3e", { hardwarePreset: "seeed_reterminal_e1004", gpioButtons: reported }));
    expect(screen.getByText("On the frame")).toBeTruthy();
    expect(screen.queryByText("Add button")).toBeNull();
    const pins = [...document.querySelectorAll<HTMLInputElement>("input[readonly]")]
      .map((input) => input.value)
      .filter((value) => /^\d+$/.test(value));
    expect(pins).toEqual(["3", "4", "5"]);
    // Read-only: no editable per-button fields yet.
    expect(document.querySelector('input[name="pin"]')).toBeNull();

    // Edit seeds the editable list with the reported map, so a save pushes
    // a change to it rather than an unrelated list.
    fireEvent.click(screen.getByText("Edit buttons"));
    const editable = [...document.querySelectorAll<HTMLInputElement>('input[name="pin"]')].map((input) => input.value);
    expect(editable).toEqual(["3", "4", "5"]);
    const labels = [...document.querySelectorAll<HTMLInputElement>('input[name="label"]')].map((input) => input.value);
    expect(labels).toEqual(["REFRESH", "LEFT", "RIGHT"]);
    expect(screen.queryByText("On the frame")).toBeNull();
    expect(screen.getByText("Add button")).toBeTruthy();
    cleanup();

    // A frame that reports no buttons says so and offers the list.
    renderPanel(cloudFrame("esp32-s3", "2026.10.7", "EPD_7in5_V2", { gpioButtons: [] }));
    expect(screen.getByText("No buttons set on the frame.")).toBeTruthy();
    expect(screen.getByText("Add button")).toBeTruthy();
    cleanup();

    // Firmware without the report (no `gpioButtons` key) keeps the plain list.
    renderPanel(cloudFrame("esp32-s3", "2026.8.31", "EPD_7in5_V2"));
    expect(screen.queryByText("On the frame")).toBeNull();
    expect(screen.getByText("Add button")).toBeTruthy();
  });

  it("enables the time zone field from firmware 2026.8.34", () => {
    renderPanel(cloudFrame("esp32-s3", "2026.8.34"));
    expect(document.querySelector('[name="timezone"]')?.matches(":disabled")).toBe(false);
  });

  it("offers debug, the HTTP ceiling and GPIO buttons on firmware from 2026.8.31, disabled below it", () => {
    renderPanel(cloudFrame("esp32-s3", "2026.8.31"));
    const debug = document.querySelector<HTMLButtonElement>('button[name="debug"]');
    expect(debug, "the debug switch is missing").toBeTruthy();
    expect(debug?.matches(":disabled")).toBe(false);
    expect(document.querySelector('input[name="max_http_response_bytes"]')?.matches(":disabled")).toBe(false);
    expect(screen.getByText("Add button")).toBeTruthy();
    expect(screen.getByText(/reboots the frame/i)).toBeTruthy();
    cleanup();

    renderPanel(cloudFrame("esp32-s3", "2026.8.21"));
    const oldDebug = document.querySelector<HTMLButtonElement>('button[name="debug"]');
    expect(oldDebug, "the field is hidden rather than disabled").toBeTruthy();
    expect(oldDebug?.matches(":disabled")).toBe(true);
    expect(screen.getByText(/need FrameOS 2026\.8\.31 or newer/)).toBeTruthy();
    // The ungated set stays editable.
    expect(document.querySelector<HTMLInputElement>('input[name="name"]')?.matches(":disabled")).toBe(false);
  });
});

/**
 * The "Jump to" row at the top of the panel: a link per settings heading the
 * panel actually draws, in the order it draws them. The cloud's panel draws
 * its sections in another order than a backend's (the pushable set and its
 * firmware batches first), so the order is read off the page, never assumed.
 */
function jumpLinkTargets(): string[] {
  const row = document.querySelector('[data-jump-to]');
  return Array.from(row?.querySelectorAll<HTMLAnchorElement>("a") ?? []).map((link) =>
    (link.getAttribute("href") ?? "").replace(/^#/, ""),
  );
}

// A Pico W / Pico 2 W enrolled into FrameOS Cloud (a Pimoroni Inky Frame).
// The cloud draws its scenes; the board takes the contract's `pico` profile,
// ten settings. Everything else an ESP32's panel draws (pins, the wake
// check, battery sensing, where scenes run, sounds, the page on the screen)
// is a field the board would refuse, and with it the whole save.
describe("the Settings panel on a Pico on the cloud", () => {
  // What the board reports (embedded/pico/src/pk_cloud_session.c): its panel
  // as the bare Waveshare key, no buttons and no event map.
  const picoFrame = (platform = "pico-w", panel = "EPD_7in3f", preset = "pimoroni_inky_frame_7_3"): FrameType =>
    cloudFrame(platform, "2026.12.11", panel, {
      panel,
      hardwarePreset: preset,
      localRenderSupported: false,
      renderMode: "remote",
    } as never);

  it("renders a field only for what the pico profile takes", () => {
    renderPanel(picoFrame());

    // Every control with a form name is a key of the profile.
    const rendered = renderedFieldNames();
    expect([...rendered].sort()).toEqual(["debug", "name", "render_scale", "rotate", "timezone"]);
    for (const name of rendered) {
      expect((picoCloudFrameSettingKeys as readonly string[]).includes(name), name).toBe(true);
    }
    // None is disabled behind a firmware floor: the cloud applies them as it
    // draws, whatever the board runs.
    for (const name of rendered) {
      expect(document.querySelector(`[name="${name}"]`)?.matches(":disabled"), name).toBe(false);
    }
  });

  it("draws Power cut down to deep sleep, and none of an ESP32's power fields", () => {
    renderPanel(picoFrame());

    expect(screen.getByRole("heading", { name: "Power" })).toBeTruthy();
    expect(screen.getByText("Between renders")).toBeTruthy();
    expect(screen.getByText("Stay powered (default)")).toBeTruthy();
    expect(screen.getByText("Always power off between renders")).toBeTruthy();
    expect(screen.getByText(/takes this at its next check-in/)).toBeTruthy();
    for (const esp32Only of [
      "Wake check",
      "Battery pin",
      "Battery divider",
      "Render scenes",
      "Processor speed",
      "Sleep mark",
      "Brightness",
    ]) {
      expect(screen.queryByText(esp32Only), `${esp32Only} is not a Pico's`).toBeNull();
    }
  });

  it("draws its other sections once each, and nothing a board with a runtime has", () => {
    renderPanel(picoFrame());

    const headings = Array.from(document.querySelectorAll<HTMLElement>('#panel-settings-div [id^="frame-settings-"]')).map(
      (element) => element.id,
    );
    expect(headings).toEqual([
      "frame-settings-info",
      "frame-settings-power",
      "frame-settings-palette",
      "frame-settings-service-settings",
      "frame-settings-layouts",
      "frame-settings-colors",
      "frame-settings-button-actions",
    ]);
    for (const absent of [
      "SSH keys",
      "Local network access",
      "Local API",
      "GPIO buttons",
      "Sound",
      "QR Control Code",
      "Global errors",
      "Network",
      "Device settings",
    ]) {
      expect(screen.queryByText(absent), `${absent} is not something a Pico takes`).toBeNull();
    }
    // Why the rest is not here, on the page.
    expect(screen.getByText(/A Pico draws nothing itself/)).toBeTruthy();
    expect(screen.getByText(/Its Wi-Fi and its panel are set on the board, over USB/)).toBeTruthy();
  });

  it("offers the palette on a Spectra 6 Inky Frame, and says so where the inks are fixed", () => {
    // The seven-color (ACeP) Inky Frames dither to a fixed table.
    renderPanel(picoFrame("pico-w", "EPD_7in3f", "pimoroni_inky_frame_7_3"));
    expect(screen.getByText("This panel dithers to a fixed palette.")).toBeTruthy();
    cleanup();

    // The Spectra 6 one reports EPD_7in3e, the glass a Spectra PhotoPainter
    // has: the same six colors to tune, used by the cloud as it dithers.
    renderPanel(picoFrame("pico-2w", "EPD_7in3e", "pimoroni_inky_frame_7_3_spectra"));
    expect(screen.queryByText("This panel dithers to a fixed palette.")).toBeNull();
    expect(screen.getByText(/The colors the panel dithers to\. FrameOS Cloud uses them from the next render/)).toBeTruthy();
  });

  it("saves the profile's keys and no other, whatever else the frame row holds", async () => {
    // This one request has to reach the wire: with no backend every apiFetch
    // is a synthetic 404 that never calls fetch.
    delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
    fetchMock.mockResolvedValue(Response.json({ ok: true }));
    // The row of a cloud frame carries fields of every profile (the fixture's
    // interval, scaling_mode, metrics_interval); a board that reports a newer
    // firmware than any floor would get them all were it an ESP32.
    const frame = {
      ...picoFrame("pico-2w", "EPD_7in3e", "pimoroni_inky_frame_7_3_spectra"),
      frameos_version: "9999.0.0",
      name: "Hallway",
      rotate: 90,
      debug: true,
      deep_sleep: false,
      deep_sleep_on_battery: true,
      wake_check_seconds: 900,
      battery_pin: 4,
      render_mode: "remote",
      cpu_mode: "performance",
      frame_settings_on_screen: true,
    } as unknown as FrameType;

    expect(await pushCloudFrameSettings(frame.id, frame)).toBe(true);

    const call = fetchMock.mock.calls.find((entry) => String(entry[0]).includes("/settings"));
    expect(call, "no settings request was made").toBeTruthy();
    const sent = JSON.parse(String((call![1] as RequestInit).body)) as { settings: Record<string, unknown> };
    expect(sent.settings).toEqual({
      name: "Hallway",
      rotate: 90,
      timezone: "Europe/Brussels",
      debug: true,
      deep_sleep: false,
      deep_sleep_on_battery: true,
    });
    for (const key of Object.keys(sent.settings)) {
      expect(cloudFramesContract.settings[key as keyof typeof cloudFramesContract.settings].profiles).toHaveProperty("pico");
    }
  });
});

describe("the Jump to row on a cloud frame's settings", () => {
  for (const platform of ["raspberry-pi-64", "esp32-s3", "pico-w"]) {
    it(`${platform}: links every listed heading on the page, in page order`, () => {
      renderPanel(cloudFrame(platform, "2026.11.1"));

      const targets = jumpLinkTargets();
      expect(targets.length).toBeGreaterThan(1);
      const headings = Array.from(document.querySelectorAll<HTMLElement>("#panel-settings-div [id]"));
      const positions = targets.map((id) => headings.findIndex((element) => element.id === id));
      expect(positions, "a link scrolls to a heading the panel does not draw").not.toContain(-1);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
    });
  }

  it("is the first thing on the page", () => {
    renderPanel(cloudFrame("raspberry-pi-64"));

    const panel = document.getElementById("panel-settings-div");
    expect(panel?.firstElementChild?.hasAttribute("data-jump-to")).toBe(true);
    expect(panel?.firstElementChild?.textContent).toMatch(/^Jump to:/);
  });
});
