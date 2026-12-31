import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import {
  allCloudFrameSettingKeys,
  cloudFrameFormDiffKeys,
  cloudFrameSettingKeys,
  cloudFrameSettingKeysForVersion,
  cloudFrameSettingsPayload,
  cloudFrameSupportsExtendedSettings,
  cloudFrameSupportsHardwareSettings,
  cloudFrameSupportsDisplayDriverSetting,
  cloudGpioButtonsPayload,
  cloudInputSettingsPayload,
  cloudKeyboardLayoutIds,
  cloudFrameSupportsInputSettings,
  inputCloudFrameSettingKeys,
  cloudFrameSupportsColors,
  cloudFrameSupportsEventMap,
  eventMapCloudFrameSettingKeys,
  eventMapCloudFrameSettingsMinVersion,
  esp32EventMapCloudFrameSettingKeys,
  colorsCloudFrameSettingKeys,
  colorsCloudFrameSettingsMinVersion,
  cloudFrameSupportsDither,
  ditherCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32Colors,
  esp32ColorsCloudFrameSettingKeys,
  esp32ColorsCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32Palette,
  esp32PaletteCloudFrameSettingKeys,
  esp32PaletteCloudFrameSettingsMinVersion,
  inputCloudFrameSettingsMinVersion,
  displayDriverCloudFrameSettingKeys,
  displayDriverCloudFrameSettingsMinVersion,
  cloudPalettePayload,
  cloudPartialRefreshPayload,
  cloudFrameSupportsEsp32ExtendedSettings,
  esp32CloudFrameSettingKeys,
  esp32CloudFrameSettingKeysForVersion,
  esp32ExtendedCloudFrameSettingKeys,
  esp32ExtendedCloudFrameSettingsMinVersion,
  esp32TimeZoneCloudFrameSettingKeys,
  esp32TimeZoneCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32TimeZone,
  esp32BatteryEnablePinCloudFrameSettingKeys,
  esp32BatteryEnablePinCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32BatteryEnablePin,
  esp32BuzzerCloudFrameSettingKeys,
  esp32MicrophoneCloudFrameSettingKeys,
  esp32LedCloudFrameSettingKeys,
  esp32TouchBeepCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32TouchBeep,
  esp32CpuModeCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32CpuMode,
  esp32ClickSoundsCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32ClickSounds,
  esp32BrightnessCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32Brightness,
  esp32AutoRotateCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32AutoRotate,
  esp32SleepMarkCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32SleepMark,
  esp32DimRenderCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32DimRender,
  esp32PartialRefreshCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32PartialRefresh,
  esp32UsbDiskCloudFrameSettingKeys,
  esp32UsbDiskCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32UsbDisk,
  esp32EmdxCloudFrameSettingKeys,
  esp32EmdxCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32Emdx,
  esp32RenderModeCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32RenderMode,
  cloudFrameSupportsEsp32Led,
  esp32BuzzerCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32Buzzer,
  cloudFrameSupportsEsp32VoiceChat,
  esp32PowerSettingKeys,
  extendedCloudFrameSettingKeys,
  extendedCloudFrameSettingsMinVersion,
  hardwareCloudFrameSettingKeys,
  hardwareCloudFrameSettingsMinVersion,
  cloudFrameSupportsRenderScale,
  esp32RenderScaleCloudFrameSettingKeys,
  renderScaleCloudFrameSettingKeys,
  renderScaleCloudFrameSettingsMinVersion,
  cloudFrameSupportsFrameSettingsOnScreen,
  esp32FrameSettingsOnScreenCloudFrameSettingKeys,
  frameSettingsOnScreenCloudFrameSettingKeys,
  frameSettingsOnScreenCloudFrameSettingsMinVersion,
  cloudFrameSupportsCpuMode,
  cpuModeCloudFrameSettingKeys,
  cpuModeCloudFrameSettingsMinVersion,
  cloudFrameSupportsEpaperWaveform,
  epaperWaveformCloudFrameSettingKeys,
  epaperWaveformCloudFrameSettingsMinVersion,
  cloudFrameSupportsSound,
  cloudSoundRoutePayload,
  esp32SoundCloudFrameSettingKeys,
  soundCloudFrameSettingKeys,
  soundCloudFrameSettingsMinVersion,
  picoCloudFrameSettingKeys,
  picoCloudFrameSettingKeysForVersion,
  picoCloudFrameTakesSetting,
} from "../../../../../../frontend/src/utils/cloudFrameSettings";
import { cloudFrameSettingKeysToSend } from "../../../../../../frontend/src/utils/cloudFrameApi";
import { contractProfileServes, contractSettingKeys } from "../../lib/cloud-frames-contract";
import {
  EPAPER_WAVEFORM_OPTIONS_MAX,
  EPAPER_WAVEFORM_RISK,
  epaperWaveform,
  epaperWaveformOptionsOf,
  epaperWaveformOptionsText,
} from "../../../../../../frontend/src/utils/epaperWaveform";
import {
  EPAPER_WAVEFORMS,
  EPAPER_WAVEFORM_OPTIONS,
} from "../../../../../../frontend/src/generated/epaperWaveforms.gen";
import {
  allowedFrameCommandTypes,
  allowedFrameSettings,
  esp32BatteryEnablePinFrameSettingKeys,
  esp32BatteryEnablePinFrameSettingsMinVersion,
  esp32BuzzerFrameSettingKeys,
  esp32BuzzerFrameSettingsMinVersion,
  esp32VoiceChatFrameSettingKeys,
  esp32MicrophoneFrameSettingKeys,
  esp32LedFrameSettingKeys,
  esp32TouchBeepFrameSettingKeys,
  esp32TouchBeepFrameSettingsMinVersion,
  esp32CpuModeFrameSettingKeys,
  esp32ClickSoundsFrameSettingKeys,
  esp32BrightnessFrameSettingKeys,
  esp32BrightnessFrameSettingsMinVersion,
  esp32AutoRotateFrameSettingKeys,
  esp32AutoRotateFrameSettingsMinVersion,
  esp32SleepMarkFrameSettingKeys,
  esp32DimRenderFrameSettingKeys,
  esp32PartialRefreshFrameSettingKeys,
  esp32PartialRefreshFrameSettingsMinVersion,
  esp32DimRenderFrameSettingsMinVersion,
  esp32EmdxFrameSettingKeys,
  esp32SoundFrameSettingKeys,
  esp32EmdxFrameSettingsMinVersion,
  esp32SleepMarkFrameSettingsMinVersion,
  esp32UsbDiskFrameSettingKeys,
  esp32UsbDiskFrameSettingsMinVersion,
  esp32CpuModeFrameSettingsMinVersion,
  cpuModeFrameSettingKeys,
  cpuModeFrameSettingsMinVersion,
  epaperWaveformFrameSettingKeys,
  epaperWaveformFrameSettingsMinVersion,
  esp32EpaperWaveformFrameSettingKeys,
  esp32VoiceChatFrameSettingsMinVersion,
  esp32ExtendedFrameSettingKeys,
  esp32ExtendedFrameSettingsMinVersion,
  esp32OnlySettableKeys,
  esp32SettableKeys,
  esp32TimeZoneFrameSettingKeys,
  esp32TimeZoneFrameSettingsMinVersion,
  isValidTimeZoneName,
  extendedFrameSettingKeys,
  extendedFrameSettingsMinVersion,
  frameSupportsExtendedSettings,
  frameSupportsHardwareSettings,
  frameSupportsInputSettings,
  frameSettingsRefusal,
  picoMaxMessageBytes,
  picoSettingsMaxBytes,
  triplePressMinVersion,
  screenLockMinVersion,
  toggleLightMinVersion,
  gpioButtonRolesMinVersion,
  hardwareFrameSettingKeys,
  hardwareFrameSettingsMinVersion,
  inputFrameSettingKeys,
  inputFrameSettingsMinVersion,
  colorsFrameSettingKeys,
  colorsFrameSettingsMinVersion,
  ditherMinVersion,
  frameSupportsColorsSettings,
  esp32ColorsFrameSettingKeys,
  esp32EventMapFrameSettingKeys,
  eventMapFrameSettingKeys,
  eventMapFrameSettingsMinVersion,
  frameSupportsEventMapSettings,
  esp32PaletteFrameSettingKeys,
  esp32PaletteFrameSettingsMinVersion,
  esp32ColorsFrameSettingsMinVersion,
  esp32RenderScaleFrameSettingKeys,
  frameSupportsRenderScaleSettings,
  renderScaleFrameSettingKeys,
  renderScaleFrameSettingsMinVersion,
  esp32FrameSettingsOnScreenFrameSettingKeys,
  frameSettingsOnScreenFrameSettingKeys,
  frameSettingsOnScreenFrameSettingsMinVersion,
  frameSupportsFrameSettingsOnScreen,
} from "../../lib/frames";

// Save and Render in the shared SPA used to POST /api/frames/{id} and
// /api/frames/{id}/event/render — neither existed on the cloud at first, so
// both always errored. Full saves go through /settings; render, restart,
// reboot and rename now ride the canonical backend paths, which the cloud
// serves as queue aliases (event shim, /restart, /reboot, POST
// /api/frames/{id}). The settings allowlist
// is triple-declared (SPA, this app's src/lib/frames.ts, and the device's
// CLOUD_SETTINGS_ALLOWLIST) and the device refuses the WHOLE push on an
// unknown key, so one extra key silently drops every setting. Pin the
// agreement between the two halves we can see from here.

describe("cloud settings push", () => {
  it("sends only keys the control plane accepts", () => {
    for (const key of allCloudFrameSettingKeys) {
      expect(
        allowedFrameSettings.has(key),
        `${key} is sent by the SPA but not on the control plane's allowlist`,
      ).toBe(true);
    }
  });

  it("covers every key the control plane accepts", () => {
    // allCloudFrameSettingKeys is the superset: base keys for every frame,
    // the extended Pi/Linux batch, and the power keys only the esp32
    // firmware consumes.
    for (const key of allowedFrameSettings.keys()) {
      expect(
        (allCloudFrameSettingKeys as readonly string[]).includes(key),
        `${key} is accepted by the control plane but never sent by the SPA`,
      ).toBe(true);
    }
  });

  it("agrees with the control plane on which keys are the extended batch, and its floor", () => {
    expect(new Set(extendedCloudFrameSettingKeys)).toEqual(extendedFrameSettingKeys);
    expect(extendedCloudFrameSettingsMinVersion).toBe(extendedFrameSettingsMinVersion);
    // Extended keys are Pi/Linux first: the route refuses them for esp32
    // frames unless the esp32 firmware later learned the same wire key
    // (max_http_response_bytes, 2026.8.31) — and then only behind its own
    // gate. The SPA's ungated esp32 list must not carry any of them.
    for (const key of extendedCloudFrameSettingKeys) {
      expect(esp32SettableKeys.has(key)).toBe(esp32ExtendedFrameSettingKeys.has(key));
      expect(esp32OnlySettableKeys.has(key)).toBe(false);
      expect((esp32CloudFrameSettingKeys as readonly string[]).includes(key)).toBe(false);
    }
  });

  it("agrees with the control plane on what the esp32 firmware applies, and its gated tail", () => {
    // Ungated: exactly the control plane's esp32 subset minus the tails.
    const ungated = [...esp32SettableKeys].filter(
      (key) =>
        !esp32ExtendedFrameSettingKeys.has(key) &&
        !esp32TimeZoneFrameSettingKeys.has(key) &&
        !esp32BatteryEnablePinFrameSettingKeys.has(key) &&
        !esp32ColorsFrameSettingKeys.has(key) &&
        !esp32EventMapFrameSettingKeys.has(key) &&
        !esp32RenderScaleFrameSettingKeys.has(key) &&
        !esp32FrameSettingsOnScreenFrameSettingKeys.has(key) &&
        !esp32PaletteFrameSettingKeys.has(key) &&
        !esp32BuzzerFrameSettingKeys.has(key) &&
        !esp32VoiceChatFrameSettingKeys.has(key) &&
        !esp32MicrophoneFrameSettingKeys.has(key) &&
        !esp32LedFrameSettingKeys.has(key) &&
        !esp32TouchBeepFrameSettingKeys.has(key) &&
        !esp32CpuModeFrameSettingKeys.has(key) &&
        !esp32ClickSoundsFrameSettingKeys.has(key) &&
        !esp32BrightnessFrameSettingKeys.has(key) &&
        !esp32DimRenderFrameSettingKeys.has(key) &&
        !esp32AutoRotateFrameSettingKeys.has(key) &&
        !esp32UsbDiskFrameSettingKeys.has(key) &&
        !esp32SleepMarkFrameSettingKeys.has(key) &&
        !esp32PartialRefreshFrameSettingKeys.has(key) &&
        !esp32EmdxFrameSettingKeys.has(key) &&
        !esp32SoundFrameSettingKeys.has(key) &&
        !esp32EpaperWaveformFrameSettingKeys.has(key),
    );
    expect(new Set(esp32CloudFrameSettingKeys)).toEqual(new Set(ungated));
    expect(new Set(esp32ExtendedCloudFrameSettingKeys)).toEqual(esp32ExtendedFrameSettingKeys);
    expect(esp32ExtendedCloudFrameSettingsMinVersion).toBe(esp32ExtendedFrameSettingsMinVersion);
    for (const key of esp32ExtendedCloudFrameSettingKeys) {
      expect(esp32SettableKeys.has(key)).toBe(true);
      expect(allowedFrameSettings.has(key)).toBe(true);
    }
    expect(cloudFrameSupportsEsp32ExtendedSettings("2026.8.30")).toBe(false);
    expect(cloudFrameSupportsEsp32ExtendedSettings("2026.8.31")).toBe(true);
    expect(esp32CloudFrameSettingKeysForVersion("2026.8.30")).toEqual([...esp32CloudFrameSettingKeys]);
    expect(esp32CloudFrameSettingKeysForVersion("2026.8.31")).toEqual([
      ...esp32CloudFrameSettingKeys,
      ...esp32ExtendedCloudFrameSettingKeys,
    ]);
    // The 2026.8.34 time zone tail, same contract.
    expect(new Set(esp32TimeZoneCloudFrameSettingKeys)).toEqual(esp32TimeZoneFrameSettingKeys);
    expect(esp32TimeZoneCloudFrameSettingsMinVersion).toBe(esp32TimeZoneFrameSettingsMinVersion);
    for (const key of esp32TimeZoneCloudFrameSettingKeys) {
      expect(esp32SettableKeys.has(key)).toBe(true);
      expect(allowedFrameSettings.has(key)).toBe(true);
    }
    expect(cloudFrameSupportsEsp32TimeZone("2026.8.33")).toBe(false);
    expect(cloudFrameSupportsEsp32TimeZone("2026.8.34")).toBe(true);
    expect(esp32CloudFrameSettingKeysForVersion("2026.8.34")).toEqual([
      ...esp32CloudFrameSettingKeys,
      ...esp32ExtendedCloudFrameSettingKeys,
      ...esp32TimeZoneCloudFrameSettingKeys,
    ]);
    // The 2026.8.39 battery enable pin tail, same contract. It is a power
    // key (the form binds and diffs it with the rest — esp32PowerSettingKeys)
    // but never rides an ungated push.
    expect(new Set(esp32BatteryEnablePinCloudFrameSettingKeys)).toEqual(esp32BatteryEnablePinFrameSettingKeys);
    expect(esp32BatteryEnablePinCloudFrameSettingsMinVersion).toBe(esp32BatteryEnablePinFrameSettingsMinVersion);
    for (const key of esp32BatteryEnablePinCloudFrameSettingKeys) {
      expect(esp32SettableKeys.has(key)).toBe(true);
      expect(esp32OnlySettableKeys.has(key)).toBe(true);
      expect(allowedFrameSettings.has(key)).toBe(true);
      expect((esp32PowerSettingKeys as readonly string[]).includes(key)).toBe(true);
      expect((esp32CloudFrameSettingKeys as readonly string[]).includes(key)).toBe(false);
    }
    expect(cloudFrameSupportsEsp32BatteryEnablePin("2026.8.38")).toBe(false);
    expect(cloudFrameSupportsEsp32BatteryEnablePin("2026.8.39")).toBe(true);
    expect(esp32CloudFrameSettingKeysForVersion("2026.8.38")).toEqual([
      ...esp32CloudFrameSettingKeys,
      ...esp32ExtendedCloudFrameSettingKeys,
      ...esp32TimeZoneCloudFrameSettingKeys,
    ]);
    expect(esp32CloudFrameSettingKeysForVersion("2026.8.39")).toEqual([
      ...esp32CloudFrameSettingKeys,
      ...esp32ExtendedCloudFrameSettingKeys,
      ...esp32TimeZoneCloudFrameSettingKeys,
      ...esp32BatteryEnablePinCloudFrameSettingKeys,
    ]);
    // Never a Pi-only key toward the chip: the route (and the firmware)
    // refuse the whole push on them. (timezone moved to the gated tail.)
    for (const key of [...esp32CloudFrameSettingKeys, ...esp32ExtendedCloudFrameSettingKeys]) {
      expect(key).not.toBe("timezone");
      expect(key).not.toBe("palette");
      expect(key).not.toBe("device_config");
    }
  });

  it("validates the time zone as an IANA name, not just a short string", () => {
    // PATCH /settings used to take any string up to 64 chars; the device
    // console and fos_tz only accept the Area/Location shape.
    for (const zone of ["Europe/Brussels", "UTC", "America/Argentina/Buenos_Aires", "Etc/GMT+2"]) {
      expect(isValidTimeZoneName(zone), zone).toBe(true);
      expect(allowedFrameSettings.get("timezone")?.(zone), zone).toBe(true);
    }
    for (const zone of ["", " ", "not a zone; drop table", "Europe/", "/Brussels", "Europe//Brussels", 42, null]) {
      expect(isValidTimeZoneName(zone), JSON.stringify(zone)).toBe(false);
      expect(allowedFrameSettings.get("timezone")?.(zone), JSON.stringify(zone)).toBe(false);
    }
    expect(allowedFrameSettings.get("timezone")?.(`Europe/${"x".repeat(64)}`)).toBe(false);
  });

  it("gates the ESP32 button beep on its own floor", () => {
    // 2026.10.12: the buzzer a button press sounds, and its pitch. Chip keys
    // the form binds and diffs with esp32PowerSettingKeys, that never ride a
    // push to older firmware.
    expect([...esp32BuzzerCloudFrameSettingKeys].sort()).toEqual(["buzzer_pin", "buzzer_tone_hz"]);
    expect(new Set(esp32BuzzerCloudFrameSettingKeys)).toEqual(esp32BuzzerFrameSettingKeys);
    expect(esp32BuzzerCloudFrameSettingsMinVersion).toBe(esp32BuzzerFrameSettingsMinVersion);
    for (const key of ["buzzer_pin", "buzzer_tone_hz"]) {
      expect(esp32OnlySettableKeys.has(key)).toBe(true);
      expect((esp32PowerSettingKeys as readonly string[]).includes(key)).toBe(true);
    }
    expect(cloudFrameSupportsEsp32Buzzer("2026.10.11")).toBe(false);
    expect(cloudFrameSupportsEsp32Buzzer("2026.10.12")).toBe(true);
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.11")).not.toContain("buzzer_pin");
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.11")).not.toContain("buzzer_tone_hz");
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.12")).toContain("buzzer_pin");
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.12")).toContain("buzzer_tone_hz");
    const tone = allowedFrameSettings.get("buzzer_tone_hz");
    for (const value of [100, 2000, 10000]) {
      expect(tone?.(value), String(value)).toBe(true);
    }
    for (const value of [99, 10001, 2000.5, "2000", null]) {
      expect(tone?.(value), JSON.stringify(value)).toBe(false);
    }
    const check = allowedFrameSettings.get("buzzer_pin");
    for (const value of [-1, 0, 45, 48]) {
      expect(check?.(value), String(value)).toBe(true);
    }
    for (const value of [-2, 49, 1.5, "45", null, true]) {
      expect(check?.(value), JSON.stringify(value)).toBe(false);
    }
    // The form holds what the text input typed; the payload sends a number.
    expect(
      cloudFrameSettingsPayload({ buzzer_pin: "45", buzzer_tone_hz: "2700" }, ["buzzer_pin", "buzzer_tone_hz"]),
    ).toEqual({ buzzer_pin: 45, buzzer_tone_hz: 2700 });
  });

  it("gates the ESP32 voice chat switch on its own floor", () => {
    // 2026.10.20: holding LEFT+RIGHT opens the microphone (docs/voice-chat.md).
    // A chip key that never rides a push to older firmware.
    expect(esp32OnlySettableKeys.has("voice_chat")).toBe(true);
    expect([...esp32VoiceChatFrameSettingKeys]).toEqual(["voice_chat"]);
    expect(esp32VoiceChatFrameSettingsMinVersion).toBe("2026.10.20");
    expect(cloudFrameSupportsEsp32VoiceChat("2026.10.19")).toBe(false);
    expect(cloudFrameSupportsEsp32VoiceChat("2026.10.20")).toBe(true);
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.19")).not.toContain("voice_chat");
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.20")).toContain("voice_chat");
    const check = allowedFrameSettings.get("voice_chat");
    for (const value of [true, false]) {
      expect(check?.(value), String(value)).toBe(true);
    }
    for (const value of [1, "true", null, "off"]) {
      expect(check?.(value), JSON.stringify(value)).toBe(false);
    }
    expect(cloudFrameSettingsPayload({ voice_chat: false }, ["voice_chat"])).toEqual({ voice_chat: false });
  });

  it("gates the ESP32 microphone pins on the voice chat floor, as their own list", () => {
    // 2026.10.20: the PDM microphone's clock, data and power GPIO
    // (docs/voice-chat.md), read at every session's start. Chip keys that
    // never ride a push to older firmware; the voice chat switch's list does
    // not carry them, nor theirs the switch.
    const keys = ["mic_clk_pin", "mic_data_pin", "mic_pwr_pin"] as const;
    expect([...esp32MicrophoneFrameSettingKeys].sort()).toEqual([...keys]);
    expect([...esp32MicrophoneCloudFrameSettingKeys].sort()).toEqual([...keys]);
    for (const key of keys) {
      expect(esp32OnlySettableKeys.has(key)).toBe(true);
      expect((esp32PowerSettingKeys as readonly string[]).includes(key)).toBe(true);
      expect(esp32VoiceChatFrameSettingKeys.has(key)).toBe(false);
      expect(esp32CloudFrameSettingKeysForVersion("2026.10.19")).not.toContain(key);
      expect(esp32CloudFrameSettingKeysForVersion("2026.10.20")).toContain(key);
      const check = allowedFrameSettings.get(key);
      for (const value of [-1, 0, 42, 48]) {
        expect(check?.(value), `${key} ${value}`).toBe(true);
      }
      for (const value of [-2, 49, 1.5, "42", null, true]) {
        expect(check?.(value), `${key} ${JSON.stringify(value)}`).toBe(false);
      }
    }
    expect(cloudFrameSettingsPayload({ mic_clk_pin: "42", mic_data_pin: "41", mic_pwr_pin: "-1" }, keys)).toEqual({
      mic_clk_pin: 42,
      mic_data_pin: 41,
      mic_pwr_pin: -1,
    });
  });

  it("gates the touch beep and the stay-awake time on their floor", () => {
    expect([...esp32TouchBeepFrameSettingKeys].sort()).toEqual(["awake_after_input_seconds", "touch_beep"]);
    expect(esp32TouchBeepCloudFrameSettingsMinVersion).toBe(esp32TouchBeepFrameSettingsMinVersion);
    expect(cloudFrameSupportsEsp32TouchBeep("2026.11.5")).toBe(false);
    expect(cloudFrameSupportsEsp32TouchBeep("2026.11.6")).toBe(true);
  });

  it("gates the tap and click sounds on their floor", () => {
    expect([...esp32ClickSoundsFrameSettingKeys]).toEqual(["click_sounds"]);
    expect(esp32ClickSoundsCloudFrameSettingsMinVersion).toBe("2026.11.15");
    expect(cloudFrameSupportsEsp32ClickSounds("2026.11.14")).toBe(false);
    expect(cloudFrameSupportsEsp32ClickSounds("2026.11.15")).toBe(true);
  });

  it("gates the glass's brightness and its dim after idle on their floor", () => {
    expect([...esp32BrightnessFrameSettingKeys].sort()).toEqual(["brightness", "dim_after_seconds", "dim_brightness"]);
    expect(esp32BrightnessCloudFrameSettingsMinVersion).toBe(esp32BrightnessFrameSettingsMinVersion);
    expect(cloudFrameSupportsEsp32Brightness("2026.11.15")).toBe(false);
    expect(cloudFrameSupportsEsp32Brightness("2026.11.16")).toBe(true);
  });

  it("gates auto-rotate on its floor", () => {
    expect([...esp32AutoRotateFrameSettingKeys]).toEqual(["auto_rotate"]);
    expect(esp32AutoRotateCloudFrameSettingsMinVersion).toBe(esp32AutoRotateFrameSettingsMinVersion);
    expect(cloudFrameSupportsEsp32AutoRotate("2026.11.16")).toBe(false);
    expect(cloudFrameSupportsEsp32AutoRotate("2026.11.17")).toBe(true);
  });

  it("gates how often a dimmed glass is drawn on its floor", () => {
    expect([...esp32DimRenderFrameSettingKeys]).toEqual(["dim_render_seconds"]);
    expect(esp32DimRenderCloudFrameSettingsMinVersion).toBe(esp32DimRenderFrameSettingsMinVersion);
    expect(cloudFrameSupportsEsp32DimRender("2026.12.7")).toBe(false);
    expect(cloudFrameSupportsEsp32DimRender("2026.12.8")).toBe(true);
    expect(esp32CloudFrameSettingKeysForVersion("2026.12.7")).not.toContain("dim_render_seconds");
    expect(esp32CloudFrameSettingKeysForVersion("2026.12.8")).toContain("dim_render_seconds");
  });

  it("gates the sleep mark on its floor", () => {
    expect([...esp32SleepMarkFrameSettingKeys]).toEqual(["sleep_mark"]);
    expect(esp32SleepMarkCloudFrameSettingsMinVersion).toBe(esp32SleepMarkFrameSettingsMinVersion);
    expect(cloudFrameSupportsEsp32SleepMark("2026.12.2")).toBe(false);
    expect(cloudFrameSupportsEsp32SleepMark("2026.12.3")).toBe(true);
    expect(esp32CloudFrameSettingKeysForVersion("2026.12.2")).not.toContain("sleep_mark");
    expect(esp32CloudFrameSettingKeysForVersion("2026.12.3")).toContain("sleep_mark");
    expect(cloudFrameSettingsPayload({ sleep_mark: false }, ["sleep_mark"])).toEqual({ sleep_mark: false });
    const esp32 = { frameosVersion: "2026.12.2", hardware: { platform: "esp32-s3", panel: "EPD_3in97" } };
    expect(frameSettingsRefusal(esp32, { sleep_mark: false })).toEqual({
      error: "settings_need_newer_firmware",
      minFrameosVersion: "2026.12.3",
    });
    expect(frameSettingsRefusal({ ...esp32, frameosVersion: "2026.12.3" }, { sleep_mark: false })).toBeNull();
  });

  it("gates the 7.5\" B's partial refresh on its floor", () => {
    expect([...esp32PartialRefreshFrameSettingKeys]).toEqual(["partial_refresh"]);
    expect(esp32PartialRefreshCloudFrameSettingsMinVersion).toBe(esp32PartialRefreshFrameSettingsMinVersion);
    expect(cloudFrameSupportsEsp32PartialRefresh("2026.12.9")).toBe(false);
    expect(cloudFrameSupportsEsp32PartialRefresh("2026.12.10")).toBe(true);
    expect(esp32CloudFrameSettingKeysForVersion("2026.12.9")).not.toContain("partial_refresh");
    expect(esp32CloudFrameSettingKeysForVersion("2026.12.10")).toContain("partial_refresh");
    const esp32 = { frameosVersion: "2026.12.9", hardware: { platform: "esp32", panel: "EPD_7in5b_V2" } };
    expect(frameSettingsRefusal(esp32, { partial_refresh: "type3" })).toEqual({
      error: "settings_need_newer_firmware",
      minFrameosVersion: "2026.12.10",
    });
    expect(frameSettingsRefusal({ ...esp32, frameosVersion: "2026.12.10" }, { partial_refresh: "type3" })).toBeNull();
  });

  it("gates the USB disk's Samsung EMDX on the network on its floor, an ESP32-only batch", () => {
    // 2026.12.7 (docs/usb-disk.md "The display on the network").
    const keys = ["emdx_host", "emdx_pin", "emdx_standby", "picture_via"];
    expect([...esp32EmdxFrameSettingKeys].sort()).toEqual(keys);
    expect([...esp32EmdxCloudFrameSettingKeys].sort()).toEqual(keys);
    expect(esp32EmdxCloudFrameSettingsMinVersion).toBe(esp32EmdxFrameSettingsMinVersion);
    expect(cloudFrameSupportsEsp32Emdx("2026.12.6")).toBe(false);
    expect(cloudFrameSupportsEsp32Emdx("2026.12.7")).toBe(true);
    for (const key of keys) {
      expect(esp32OnlySettableKeys.has(key)).toBe(true);
      expect(esp32CloudFrameSettingKeysForVersion("2026.12.6")).not.toContain(key);
      expect(esp32CloudFrameSettingKeysForVersion("2026.12.7")).toContain(key);
    }
    const board = { frameosVersion: "2026.12.6", hardware: { platform: "esp32-s3", panel: "USB_DISK" } };
    expect(frameSettingsRefusal(board, { emdx_standby: "off" })).toEqual({
      error: "settings_need_newer_firmware",
      minFrameosVersion: "2026.12.7",
    });
    expect(frameSettingsRefusal({ ...board, frameosVersion: "2026.12.7" }, { emdx_standby: "off" })).toBeNull();
  });

  it("gates the USB disk's stick on its floor, an ESP32-only batch", () => {
    // 2026.12.2 (docs/usb-disk.md): a board that is a USB stick for a display.
    const keys = ["usb_file", "usb_folder", "usb_height", "usb_inks", "usb_replug_ms", "usb_width"];
    expect([...esp32UsbDiskFrameSettingKeys].sort()).toEqual(keys);
    expect([...esp32UsbDiskCloudFrameSettingKeys].sort()).toEqual(keys);
    expect(esp32UsbDiskCloudFrameSettingsMinVersion).toBe(esp32UsbDiskFrameSettingsMinVersion);
    expect(cloudFrameSupportsEsp32UsbDisk("2026.12.1")).toBe(false);
    expect(cloudFrameSupportsEsp32UsbDisk("2026.12.2")).toBe(true);
    for (const key of keys) {
      expect(esp32OnlySettableKeys.has(key)).toBe(true);
      expect((esp32PowerSettingKeys as readonly string[]).includes(key)).toBe(true);
      expect(esp32CloudFrameSettingKeysForVersion("2026.12.1")).not.toContain(key);
      expect(esp32CloudFrameSettingKeysForVersion("2026.12.2")).toContain(key);
      expect(cloudFrameSettingKeysForVersion("9999.0.0")).not.toContain(key);
    }
    // The form keeps numbers as typed. An empty folder is the stick's root
    // and is sent; an empty file name is no name and is not.
    const payload = cloudFrameSettingsPayload(
      { usb_folder: "", usb_file: "", usb_replug_ms: "0", usb_width: "2560", usb_height: "1440" },
      esp32UsbDiskCloudFrameSettingKeys,
    );
    expect(payload).toEqual({ usb_folder: "", usb_replug_ms: 0, usb_width: 2560, usb_height: 1440 });
    for (const [key, value] of Object.entries(payload)) {
      expect(allowedFrameSettings.get(key)?.(value), key).toBe(true);
    }
    expect(
      cloudFrameSettingsPayload({ usb_folder: "SAMSUNG_E-Paper", usb_file: "frameos-{n}" }, esp32UsbDiskCloudFrameSettingKeys),
    ).toEqual({ usb_folder: "SAMSUNG_E-Paper", usb_file: "frameos-{n}" });
    const side = allowedFrameSettings.get("usb_width");
    for (const value of [0, 64, 2560, 8192]) {
      expect(side?.(value), String(value)).toBe(true);
    }
    for (const value of [1, 63, 8193, 1920.5, "1920", null]) {
      expect(side?.(value), JSON.stringify(value)).toBe(false);
    }
    const replug = allowedFrameSettings.get("usb_replug_ms");
    expect(replug?.(0)).toBe(true);
    expect(replug?.(60000)).toBe(true);
    expect(replug?.(60001)).toBe(false);
    expect(allowedFrameSettings.get("usb_file")?.("")).toBe(false);
    const esp32 = { frameosVersion: "2026.12.1", hardware: { platform: "esp32-s3", panel: "USB_DISK" } };
    expect(frameSettingsRefusal(esp32, { usb_folder: "/" })).toEqual({
      error: "settings_need_newer_firmware",
      minFrameosVersion: "2026.12.2",
    });
    expect(frameSettingsRefusal({ ...esp32, frameosVersion: "2026.12.2" }, { usb_folder: "/" })).toBeNull();
    expect(
      frameSettingsRefusal({ frameosVersion: "2026.12.2", hardware: { platform: "buildroot" } }, { usb_folder: "/" }),
    ).toEqual({ error: "settings_not_supported_by_device" });
  });

  it("gates the processor speed on its floor, a power key no older push carries", () => {
    // `render_mode` (docs/server-rendering.md) shares the floor.
    expect([...esp32CpuModeFrameSettingKeys].sort()).toEqual(["cpu_mode", "render_mode"]);
    expect(esp32CpuModeCloudFrameSettingsMinVersion).toBe(esp32CpuModeFrameSettingsMinVersion);
    expect(cloudFrameSupportsEsp32CpuMode("2026.11.6")).toBe(false);
    expect(cloudFrameSupportsEsp32CpuMode("2026.11.7")).toBe(true);
    expect(esp32CloudFrameSettingKeysForVersion("2026.11.6")).not.toContain("cpu_mode");
    expect(esp32CloudFrameSettingKeysForVersion("2026.11.7")).toContain("cpu_mode");
    // Both profiles' since 2026.11.15: no longer an ESP32-only power key, and
    // still one the form diffs and sends.
    expect((esp32PowerSettingKeys as readonly string[]).includes("cpu_mode")).toBe(false);
    expect(esp32OnlySettableKeys.has("cpu_mode")).toBe(false);
    expect((allCloudFrameSettingKeys as readonly string[]).includes("cpu_mode")).toBe(true);
  });

  it("gates a Pi's processor speed (its CPU governor) on its own floor", () => {
    expect([...cpuModeCloudFrameSettingKeys]).toEqual(["cpu_mode"]);
    expect([...cpuModeFrameSettingKeys]).toEqual(["cpu_mode"]);
    expect(cpuModeCloudFrameSettingsMinVersion).toBe(cpuModeFrameSettingsMinVersion);
    expect(cpuModeCloudFrameSettingsMinVersion).toBe("2026.11.15");
    expect(cloudFrameSupportsCpuMode("2026.11.14")).toBe(false);
    expect(cloudFrameSupportsCpuMode("2026.11.15")).toBe(true);
    expect(cloudFrameSettingKeysForVersion("2026.11.14")).not.toContain("cpu_mode");
    expect(cloudFrameSettingKeysForVersion("2026.11.15")).toContain("cpu_mode");
    expect(cloudFrameSettingsPayload({ cpu_mode: "performance" }, ["cpu_mode"])).toEqual({ cpu_mode: "performance" });
    const pi = { frameosVersion: "2026.11.14", hardware: { platform: "buildroot" } };
    expect(frameSettingsRefusal(pi, { cpu_mode: "performance" })).toEqual({
      error: "settings_need_newer_firmware",
      minFrameosVersion: "2026.11.15",
    });
    expect(frameSettingsRefusal({ ...pi, frameosVersion: "2026.11.15" }, { cpu_mode: "performance" })).toBeNull();
    expect(frameSettingsRefusal({ ...pi, frameosVersion: "2026.11.15" }, { cpu_mode: "ondemand" })).toEqual({
      error: "invalid_settings",
    });
  });

  it("gates the frame's volume and mute on both profiles and where sounds go on a Pi (docs/audio.md)", () => {
    expect([...soundCloudFrameSettingKeys].sort()).toEqual(
      ["volume", "muted", "sound_route", "microphone_off", "input_gain"].sort(),
    );
    expect([...esp32SoundCloudFrameSettingKeys].sort()).toEqual(["volume", "muted", "microphone_off", "input_gain"].sort());
    expect(soundCloudFrameSettingsMinVersion).toBe("2026.12.7");
    expect(cloudFrameSupportsSound("2026.12.6")).toBe(false);
    expect(cloudFrameSupportsSound("2026.12.7")).toBe(true);
    for (const key of ["volume", "muted", "sound_route", "microphone_off", "input_gain"]) {
      expect(cloudFrameSettingKeysForVersion("2026.12.6")).not.toContain(key);
      expect(cloudFrameSettingKeysForVersion("2026.12.7")).toContain(key);
      expect((allCloudFrameSettingKeys as readonly string[]).includes(key)).toBe(true);
      expect(cloudFrameFormDiffKeys()).toContain(key);
    }
    expect(esp32CloudFrameSettingKeysForVersion("2026.12.7")).toContain("volume");
    expect(esp32CloudFrameSettingKeysForVersion("2026.12.7")).toContain("muted");
    // A board has one output: nothing to choose.
    expect(esp32CloudFrameSettingKeysForVersion("9999.0.0")).not.toContain("sound_route");
    expect((esp32PowerSettingKeys as readonly string[]).includes("volume")).toBe(false);

    // The form holds the slider's number (or text) and the switch's boolean.
    const payload = cloudFrameSettingsPayload(
      {
        volume: "40",
        muted: false,
        sound_route: { media: "alsa:vc4hdmi0", feedback: "", record: "alsa:Device", junk: 1 },
        microphone_off: true,
        input_gain: "-6",
      },
      soundCloudFrameSettingKeys,
    );
    expect(payload).toEqual({
      volume: 40,
      muted: false,
      sound_route: { media: "alsa:vc4hdmi0", feedback: "", record: "alsa:Device" },
      microphone_off: true,
      input_gain: -6,
    });
    for (const [key, value] of Object.entries(payload)) {
      expect(allowedFrameSettings.get(key)?.(value), key).toBe(true);
    }
    expect(allowedFrameSettings.get("volume")?.(101)).toBe(false);
    expect(cloudSoundRoutePayload({})).toBeUndefined();
    expect(cloudSoundRoutePayload({ media: "x".repeat(65) })).toBeUndefined();
    expect(cloudSoundRoutePayload("alsa:vc4hdmi0")).toBeUndefined();

    const pi = { frameosVersion: "2026.12.6", hardware: { platform: "buildroot" } };
    expect(frameSettingsRefusal(pi, { volume: 40 })).toEqual({
      error: "settings_need_newer_firmware",
      minFrameosVersion: "2026.12.7",
    });
    expect(frameSettingsRefusal({ ...pi, frameosVersion: "2026.12.7" }, { volume: 40, muted: true })).toBeNull();
    const esp32 = { frameosVersion: "2026.12.7", hardware: { platform: "esp32-s3", panel: "EPD_7in3e" } };
    expect(frameSettingsRefusal(esp32, { volume: 40, muted: true })).toBeNull();
    expect(frameSettingsRefusal(esp32, { sound_route: { media: "" } })).toEqual({
      error: "settings_not_supported_by_device",
    });
  });

  it("gates the experimental e-paper waveform on one floor for both profiles", () => {
    expect([...epaperWaveformCloudFrameSettingKeys]).toEqual(["epaper_waveform", "epaper_waveform_options"]);
    expect([...epaperWaveformFrameSettingKeys]).toEqual(["epaper_waveform", "epaper_waveform_options"]);
    expect([...esp32EpaperWaveformFrameSettingKeys]).toEqual(["epaper_waveform", "epaper_waveform_options"]);
    expect(epaperWaveformCloudFrameSettingsMinVersion).toBe(epaperWaveformFrameSettingsMinVersion);
    expect(cloudFrameSupportsEpaperWaveform("2026.12.0")).toBe(false);
    expect(cloudFrameSupportsEpaperWaveform("2026.12.6")).toBe(true);
    expect(cloudFrameSettingKeysForVersion("2026.12.0")).not.toContain("epaper_waveform");
    expect(cloudFrameSettingKeysForVersion("2026.12.6")).toContain("epaper_waveform");
    expect(esp32CloudFrameSettingKeysForVersion("2026.12.0")).not.toContain("epaper_waveform");
    expect(esp32CloudFrameSettingKeysForVersion("2026.12.6")).toContain("epaper_waveform");
    expect((allCloudFrameSettingKeys as readonly string[]).includes("epaper_waveform")).toBe(true);
    const pi = { frameosVersion: "2026.12.0", hardware: { platform: "buildroot" } };
    expect(frameSettingsRefusal(pi, { epaper_waveform: "fastwave" })).toEqual({
      error: "settings_need_newer_firmware",
      minFrameosVersion: "2026.12.6",
    });
    expect(frameSettingsRefusal({ ...pi, frameosVersion: "2026.12.6" }, { epaper_waveform: "fastwave" })).toBeNull();
    expect(frameSettingsRefusal({ ...pi, frameosVersion: "2026.12.6" }, { epaper_waveform: "turbo" })).toEqual({
      error: "invalid_settings",
    });
  });

  it("sends the waveform's options beside it as text, and never reads the pairs", () => {
    for (const keys of [cloudFrameSettingKeysForVersion, esp32CloudFrameSettingKeysForVersion]) {
      expect(keys("2026.12.0")).not.toContain("epaper_waveform_options");
      expect(keys("2026.12.6")).toContain("epaper_waveform_options");
    }
    expect((allCloudFrameSettingKeys as readonly string[]).includes("epaper_waveform_options")).toBe(true);
    expect(cloudFrameFormDiffKeys()).toContain("epaper_waveform_options");
    expect(EPAPER_WAVEFORM_OPTIONS_MAX).toBe(128);

    // The payload: the text trimmed and nothing else done to it. A name no
    // table knows and a value out of range are the frame's to deal with.
    const payload = (text: unknown) =>
      cloudFrameSettingsPayload(
        { epaper_waveform: "fastwave", epaper_waveform_options: text },
        epaperWaveformCloudFrameSettingKeys,
      );
    expect(payload("  stock_every=100 stock_quiet_ms=1000 ")).toEqual({
      epaper_waveform: "fastwave",
      epaper_waveform_options: "stock_every=100 stock_quiet_ms=1000",
    });
    expect(payload("made_up=1 stock_every=99999 not a pair")).toEqual({
      epaper_waveform: "fastwave",
      epaper_waveform_options: "made_up=1 stock_every=99999 not a pair",
    });
    // "" is a value: the waveform's own, in place of what was typed before.
    expect(payload("")).toEqual({ epaper_waveform: "fastwave", epaper_waveform_options: "" });
    expect(payload("   ")).toEqual({ epaper_waveform: "fastwave", epaper_waveform_options: "" });
    // Never set: not sent. Too long: left out, or the whole push is refused.
    expect(payload(undefined)).toEqual({ epaper_waveform: "fastwave" });
    expect(payload("x".repeat(EPAPER_WAVEFORM_OPTIONS_MAX))).toEqual({
      epaper_waveform: "fastwave",
      epaper_waveform_options: "x".repeat(EPAPER_WAVEFORM_OPTIONS_MAX),
    });
    expect(payload("x".repeat(EPAPER_WAVEFORM_OPTIONS_MAX + 1))).toEqual({ epaper_waveform: "fastwave" });
    // Kept while the waveform is the panel's own.
    expect(
      cloudFrameSettingsPayload(
        { epaper_waveform: "stock", epaper_waveform_options: "stock_every=100" },
        epaperWaveformCloudFrameSettingKeys,
      ),
    ).toEqual({ epaper_waveform: "stock", epaper_waveform_options: "stock_every=100" });

    // The control plane: a string of at most 128 characters, on the waveform's floor.
    for (const platform of ["buildroot", "esp32-s3"]) {
      const old = { frameosVersion: "2026.12.0", hardware: { platform } };
      const current = { ...old, frameosVersion: "2026.12.6" };
      expect(frameSettingsRefusal(old, { epaper_waveform_options: "stock_every=100" })).toEqual({
        error: "settings_need_newer_firmware",
        minFrameosVersion: "2026.12.6",
      });
      expect(frameSettingsRefusal(current, { epaper_waveform_options: "stock_every=100 stock_quiet_ms=1000" })).toBeNull();
      expect(frameSettingsRefusal(current, { epaper_waveform_options: "" })).toBeNull();
      expect(frameSettingsRefusal(current, { epaper_waveform_options: "made_up=1 and words" })).toBeNull();
      expect(frameSettingsRefusal(current, { epaper_waveform_options: "x".repeat(128) })).toBeNull();
      expect(frameSettingsRefusal(current, { epaper_waveform_options: "x".repeat(129) })).toEqual({
        error: "invalid_settings",
      });
      expect(frameSettingsRefusal(current, { epaper_waveform_options: 100 })).toEqual({ error: "invalid_settings" });
      expect(frameSettingsRefusal(current, { epaper_waveform_options: { stock_every: 100 } })).toEqual({
        error: "invalid_settings",
      });
    }
  });

  it("reads a waveform's options and their help off the generated table", () => {
    expect(epaperWaveformOptionsOf(epaperWaveform("stock"))).toEqual([]);
    for (const wave of EPAPER_WAVEFORMS) {
      const options = epaperWaveformOptionsOf(wave);
      // The keys of its `options`, in the table's order, each with its words.
      expect(options.map((option) => option.name).sort()).toEqual(Object.keys(wave.options).sort());
      expect(options).toEqual(EPAPER_WAVEFORM_OPTIONS.filter((option) => options.includes(option)));
      for (const option of options) {
        expect(option.title && option.unit && option.summary).toBeTruthy();
        expect(wave.options[option.name]).toBeGreaterThanOrEqual(option.min);
        expect(wave.options[option.name]).toBeLessThanOrEqual(option.max);
      }
      expect(wave.optionsText.length).toBeLessThanOrEqual(EPAPER_WAVEFORM_OPTIONS_MAX);
    }
    expect(EPAPER_WAVEFORM_RISK).toMatch(/risk/i);
    expect(epaperWaveformOptionsText(" pulse_white=8 ")).toBe("pulse_white=8");
    expect(epaperWaveformOptionsText("")).toBe("");
    expect(epaperWaveformOptionsText(8)).toBeUndefined();
    expect(epaperWaveformOptionsText("x".repeat(EPAPER_WAVEFORM_OPTIONS_MAX + 1))).toBeUndefined();
  });

  it("gates where the scenes run on the same floor, an ESP32-only key", () => {
    expect(esp32RenderModeCloudFrameSettingsMinVersion).toBe("2026.11.7");
    expect(cloudFrameSupportsEsp32RenderMode("2026.11.6")).toBe(false);
    expect(cloudFrameSupportsEsp32RenderMode("2026.11.7")).toBe(true);
    expect((esp32PowerSettingKeys as readonly string[]).includes("render_mode")).toBe(true);
    expect(esp32CloudFrameSettingKeysForVersion("2026.11.6")).not.toContain("render_mode");
    expect(esp32CloudFrameSettingKeysForVersion("2026.11.7")).toContain("render_mode");
    expect(esp32OnlySettableKeys.has("render_mode")).toBe(true);
    expect(cloudFrameSettingsPayload({ render_mode: "remote" }, ["render_mode"])).toEqual({ render_mode: "remote" });
  });

  it("gates the ESP32 status LED on the voice chat floor, as its own list", () => {
    // 2026.10.20: the board LED that follows the buzzer's notes (fos_led.c):
    // its GPIO and how it is lit. Chip keys that never ride a push to older
    // firmware; neither the voice chat's nor the microphone's list carries
    // them.
    expect([...esp32LedFrameSettingKeys].sort()).toEqual(["led_pin", "led_type"]);
    expect([...esp32LedCloudFrameSettingKeys].sort()).toEqual(["led_pin", "led_type"]);
    expect(cloudFrameSupportsEsp32Led("2026.10.19")).toBe(false);
    expect(cloudFrameSupportsEsp32Led("2026.10.20")).toBe(true);
    for (const key of ["led_pin", "led_type"]) {
      expect(esp32OnlySettableKeys.has(key)).toBe(true);
      expect((esp32PowerSettingKeys as readonly string[]).includes(key)).toBe(true);
      expect(esp32VoiceChatFrameSettingKeys.has(key)).toBe(false);
      expect(esp32MicrophoneFrameSettingKeys.has(key)).toBe(false);
      expect(esp32CloudFrameSettingKeysForVersion("2026.10.19")).not.toContain(key);
      expect(esp32CloudFrameSettingKeysForVersion("2026.10.20")).toContain(key);
    }
    const pin = allowedFrameSettings.get("led_pin");
    for (const value of [-1, 0, 6, 48]) {
      expect(pin?.(value), `led_pin ${value}`).toBe(true);
    }
    for (const value of [-2, 49, 1.5, "6", null, true]) {
      expect(pin?.(value), `led_pin ${JSON.stringify(value)}`).toBe(false);
    }
    const type = allowedFrameSettings.get("led_type");
    for (const value of ["gpio", "gpio_inverted", "ws2812"]) {
      expect(type?.(value), `led_type ${value}`).toBe(true);
    }
    for (const value of ["rgb", "", 1, null, true]) {
      expect(type?.(value), `led_type ${JSON.stringify(value)}`).toBe(false);
    }
    // The form keeps the pin as a string and the type as its enum value.
    expect(cloudFrameSettingsPayload({ led_pin: "6", led_type: "gpio_inverted" }, ["led_pin", "led_type"])).toEqual({
      led_pin: 6,
      led_type: "gpio_inverted",
    });
  });

  it("validates the battery enable pin like the battery pin: a GPIO or -1", () => {
    const check = allowedFrameSettings.get("battery_enable_pin");
    for (const value of [-1, 0, 21, 48]) {
      expect(check?.(value), String(value)).toBe(true);
    }
    for (const value of [-2, 49, 1.5, "21", null, true]) {
      expect(check?.(value), JSON.stringify(value)).toBe(false);
    }
  });

  it("decides firmware support the same way the control plane does", () => {
    // Both halves see the same reported version; if they disagree the SPA
    // offers fields the route then refuses (or hides ones it would accept).
    for (const version of [
      null,
      undefined,
      "",
      "   ",
      "unknown",
      "nightly",
      "2026.8.21",
      "2026.8.29",
      "2026.8.30",
      "v2026.8.30",
      "2026.8.30+abc123",
      "2026.8.31",
      "2026.9.0",
      "2026.10.0",
      "2027.1.0",
    ]) {
      expect(
        cloudFrameSupportsExtendedSettings(version),
        `SPA vs control plane disagree on ${JSON.stringify(version)}`,
      ).toBe(frameSupportsExtendedSettings(version));
    }
    expect(cloudFrameSupportsExtendedSettings("2026.8.29")).toBe(false);
    expect(cloudFrameSupportsExtendedSettings("2026.8.30")).toBe(true);
    expect(cloudFrameSupportsExtendedSettings("2026.10.0")).toBe(true);
    // A dev build is trusted; a frame that never reported is not.
    expect(cloudFrameSupportsExtendedSettings("unknown")).toBe(true);
    expect(cloudFrameSupportsExtendedSettings(null)).toBe(false);
  });

  it("agrees with the control plane on the hardware batch, and its floor", () => {
    expect(new Set(hardwareCloudFrameSettingKeys)).toEqual(hardwareFrameSettingKeys);
    expect(hardwareCloudFrameSettingsMinVersion).toBe(hardwareFrameSettingsMinVersion);
    for (const key of hardwareCloudFrameSettingKeys) {
      expect(allowedFrameSettings.has(key)).toBe(true);
      // gpio_buttons is the one wire key both firmwares learned in 2026.8.31,
      // each behind its own gate; palette reached the chip in 2026.10.4 with
      // its own floor; device_config never goes to a chip.
      expect(esp32SettableKeys.has(key)).toBe(
        esp32ExtendedFrameSettingKeys.has(key) || esp32PaletteFrameSettingKeys.has(key),
      );
      expect((esp32CloudFrameSettingKeys as readonly string[]).includes(key)).toBe(false);
    }
    for (const version of ["2026.8.30", "2026.8.31", "2026.9.0", "unknown", null, ""]) {
      expect(cloudFrameSupportsHardwareSettings(version), `${version}`).toBe(
        frameSupportsHardwareSettings(version),
      );
    }
    expect(cloudFrameSupportsHardwareSettings("2026.8.30")).toBe(false);
    expect(cloudFrameSupportsHardwareSettings("2026.8.31")).toBe(true);
    // Firmware between the two floors gets the extended batch and not this one.
    expect(cloudFrameSettingKeysForVersion("2026.8.30")).toEqual([
      ...cloudFrameSettingKeys,
      ...extendedCloudFrameSettingKeys,
    ]);
    expect(cloudFrameSettingKeysForVersion("2026.8.31")).toEqual([
      ...cloudFrameSettingKeys,
      ...extendedCloudFrameSettingKeys,
      ...hardwareCloudFrameSettingKeys,
    ]);
  });

  it("converts the hardware batch into the wire shapes the validators want", () => {
    const palette = cloudPalettePayload({
      name: "Desaturated",
      colors: ["#000000", "#ffffff"],
      colorNames: ["Black", "White"],
    });
    expect(palette).toEqual({ name: "Desaturated", colors: ["#000000", "#ffffff"], colorNames: ["Black", "White"] });
    expect(allowedFrameSettings.get("palette")?.(palette)).toBe(true);
    // One unparseable colour drops the palette rather than shifting the rest.
    expect(cloudPalettePayload({ colors: ["#000000", "white"] })).toBeUndefined();
    expect(cloudPalettePayload({ colors: ["#000000"], colorNames: ["a", "b"] })).toEqual({ colors: ["#000000"] });

    const partial = cloudPartialRefreshPayload({
      partial: "true",
      partialMaxAreaPercent: "15",
      partialMaxRefreshesBeforeFull: "30",
      vcom: "-1.5",
      pins: { rst: 17 },
      renderMode: "local",
    });
    expect(partial).toEqual({ partial: true, partialMaxAreaPercent: 15, partialMaxRefreshesBeforeFull: 30 });
    expect(allowedFrameSettings.get("device_config")?.(partial)).toBe(true);
    expect(cloudPartialRefreshPayload({ vcom: "-1.5" })).toBeUndefined();

    const buttons = cloudGpioButtonsPayload([{ pin: "5", label: " A " }, {}, { pin: 6, label: "B" }]);
    expect(buttons).toEqual([{ pin: 5, label: "A" }, { pin: 6, label: "B" }]);
    expect(allowedFrameSettings.get("gpio_buttons")?.(buttons)).toBe(true);
    expect(cloudGpioButtonsPayload([])).toEqual([]);
    expect(cloudGpioButtonsPayload([{ pin: 5, label: "" }])).toBeUndefined();
    expect(cloudGpioButtonsPayload([{ pin: 5, label: "A" }, { pin: 5, label: "B" }])).toBeUndefined();

    const settings = cloudFrameSettingsPayload(
      {
        name: "Kitchen",
        palette: { colors: ["#000000"] },
        device_config: { partial: true, vcom: "-1.2" },
        gpio_buttons: [{ pin: 5, label: "A" }],
      },
      cloudFrameSettingKeysForVersion("2026.8.31"),
    );
    expect(settings).toEqual({
      name: "Kitchen",
      palette: { colors: ["#000000"] },
      device_config: { partial: true },
      gpio_buttons: [{ pin: 5, label: "A" }],
    });
    for (const [key, value] of Object.entries(settings)) {
      expect(allowedFrameSettings.get(key)?.(value), key).toBe(true);
    }
  });

  it("gates the display driver on its own floor, Pi/Linux only", () => {
    expect([...displayDriverCloudFrameSettingKeys]).toEqual(["device"]);
    expect(displayDriverCloudFrameSettingsMinVersion).toBe("2026.9.22");
    expect(allowedFrameSettings.get("device")?.("pimoroni.hyperpixel4sq_touch")).toBe(true);
    expect(allowedFrameSettings.get("device")?.("framebuffer; reboot")).toBe(false);
    expect(esp32SettableKeys.has("device")).toBe(false);
    expect(cloudFrameSupportsDisplayDriverSetting("2026.9.21")).toBe(false);
    expect(cloudFrameSupportsDisplayDriverSetting("2026.9.22")).toBe(true);
    expect(cloudFrameSettingKeysForVersion("2026.9.21")).not.toContain("device");
    expect(cloudFrameSettingKeysForVersion("2026.9.22")).toContain("device");
    // A form that never touched the driver sends none: the key is only in
    // the payload once the owner picked one (or the cloud stored a pick).
    expect(cloudFrameSettingsPayload({ rotate: 90 }, cloudFrameSettingKeysForVersion("2026.9.22"))).toEqual({
      rotate: 90,
    });
    expect(
      cloudFrameSettingsPayload(
        { device: "pimoroni.hyperpixel4sq_touch" },
        cloudFrameSettingKeysForVersion("2026.9.22"),
      ),
    ).toEqual({ device: "pimoroni.hyperpixel4sq_touch" });
  });

  it("gates the ESP32 palette on its own floor", () => {
    // The Pi took `palette` with the 2026.8.31 hardware batch (restart); the
    // ESP32 keeps the colour list in its config from 2026.10.4 and applies
    // it on the next render.
    expect([...esp32PaletteCloudFrameSettingKeys]).toEqual(["palette"]);
    expect(new Set(esp32PaletteCloudFrameSettingKeys)).toEqual(esp32PaletteFrameSettingKeys);
    expect(esp32PaletteCloudFrameSettingsMinVersion).toBe(esp32PaletteFrameSettingsMinVersion);
    expect(esp32SettableKeys.has("palette")).toBe(true);
    expect(cloudFrameSupportsEsp32Palette("2026.10.3")).toBe(false);
    expect(cloudFrameSupportsEsp32Palette("2026.10.4")).toBe(true);
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.3")).not.toContain("palette");
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.4")).toContain("palette");
    // The payload is the SPA's shape, names included: the device keeps the
    // colours and drops the rest.
    expect(
      cloudFrameSettingsPayload(
        { palette: { name: "Spectra 6", colors: ["#000000", "#ffffff"], colorNames: ["black", "white"] } },
        esp32CloudFrameSettingKeysForVersion("2026.10.4"),
      ),
    ).toEqual({ palette: { name: "Spectra 6", colors: ["#000000", "#ffffff"], colorNames: ["black", "white"] } });
  });

  it("gates the colours batch on its floor, Pi/Linux only", () => {
    expect([...colorsCloudFrameSettingKeys]).toEqual(["colors"]);
    expect(new Set(colorsCloudFrameSettingKeys)).toEqual(colorsFrameSettingKeys);
    expect(colorsCloudFrameSettingsMinVersion).toBe("2026.10.2");
    expect(colorsFrameSettingsMinVersion).toBe(colorsCloudFrameSettingsMinVersion);
    // Both planes, each behind its own floor: the ESP32 keeps the block in
    // its settings slot and applies it live.
    expect(esp32SettableKeys.has("colors")).toBe(true);
    expect([...esp32ColorsCloudFrameSettingKeys]).toEqual(["colors"]);
    expect(new Set(esp32ColorsCloudFrameSettingKeys)).toEqual(esp32ColorsFrameSettingKeys);
    expect(esp32ColorsCloudFrameSettingsMinVersion).toBe(esp32ColorsFrameSettingsMinVersion);
    expect(cloudFrameSupportsEsp32Colors("2026.10.1")).toBe(false);
    expect(cloudFrameSupportsEsp32Colors("2026.10.2")).toBe(true);
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.1")).not.toContain("colors");
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.2")).toContain("colors");
    for (const version of ["2026.10.1", "2026.10.2", "2026.11.0", "unknown", null, ""]) {
      expect(cloudFrameSupportsColors(version), `${version}`).toBe(frameSupportsColorsSettings(version));
    }
    expect(cloudFrameSettingKeysForVersion("2026.10.1")).not.toContain("colors");
    expect(cloudFrameSettingKeysForVersion("2026.10.2")).toContain("colors");
    // The block goes as is: the device validates it against the contract.
    const payload = cloudFrameSettingsPayload(
      { colors: { autoFit: "off", global: { whites: -20 } } },
      cloudFrameSettingKeysForVersion("2026.10.2"),
    );
    expect(payload.colors).toEqual({ autoFit: "off", global: { whites: -20 } });
    expect(allowedFrameSettings.get("colors")?.({ autoFit: "off", global: { whites: -20 } })).toBe(true);
    expect(allowedFrameSettings.get("colors")?.({ autoFit: "sometimes" })).toBe(false);
    // `dither` is newer than its block: sent from 2026.12.8, left out before.
    expect(ditherCloudFrameSettingsMinVersion).toBe(ditherMinVersion);
    const warm = { colors: { autoFit: "on", dither: "warm" } };
    const keys = cloudFrameSettingKeysForVersion("2026.12.7");
    expect(cloudFrameSupportsDither("2026.12.7")).toBe(false);
    expect(cloudFrameSupportsDither("2026.12.8")).toBe(true);
    expect(cloudFrameSettingsPayload(warm, keys, { dither: false }).colors).toEqual({ autoFit: "on" });
    expect(cloudFrameSettingsPayload(warm, keys, { dither: true }).colors).toEqual(warm.colors);
    for (const platform of ["esp32-s3", "rpios"]) {
      expect(frameSettingsRefusal({ frameosVersion: "2026.12.7", hardware: { platform } }, warm)).toEqual({
        error: "settings_need_newer_firmware",
        minFrameosVersion: ditherMinVersion,
      });
      expect(frameSettingsRefusal({ frameosVersion: "2026.12.8", hardware: { platform } }, warm)).toBeNull();
    }
    expect(allowedFrameSettings.get("colors")?.({ global: { hues: { red: { hue: 400 } } } })).toBe(false);
  });

  it("gates the frame's event map on its floor, both profiles", () => {
    // 2026.10.20: `event_map`, what the frame's buttons do whatever scene
    // shows (docs/events.md "Event map"). One floor for the Pi runtime and
    // the ESP32 firmware; both apply it live.
    expect([...eventMapCloudFrameSettingKeys]).toEqual(["event_map"]);
    expect(new Set(eventMapCloudFrameSettingKeys)).toEqual(eventMapFrameSettingKeys);
    expect(eventMapCloudFrameSettingsMinVersion).toBe("2026.10.20");
    expect(eventMapFrameSettingsMinVersion).toBe(eventMapCloudFrameSettingsMinVersion);
    expect(esp32SettableKeys.has("event_map")).toBe(true);
    expect([...esp32EventMapCloudFrameSettingKeys]).toEqual(["event_map"]);
    expect(new Set(esp32EventMapCloudFrameSettingKeys)).toEqual(esp32EventMapFrameSettingKeys);
    for (const version of ["2026.10.19", "2026.10.20", "2026.11.0", "unknown", null, ""]) {
      expect(cloudFrameSupportsEventMap(version), `${version}`).toBe(frameSupportsEventMapSettings(version));
    }
    expect(cloudFrameSettingKeysForVersion("2026.10.19")).not.toContain("event_map");
    expect(cloudFrameSettingKeysForVersion("2026.10.20")).toContain("event_map");
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.19")).not.toContain("event_map");
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.20")).toContain("event_map");
    // The rules go as rules, non-rules dropped; the device validates the rest.
    const prev = { event: "button", match: { label: "LEFT", action: "longPress" }, emit: "setCurrentScene", as: { direction: "prev" } };
    const payload = cloudFrameSettingsPayload(
      { event_map: [prev, { event: "button" }] } as never,
      cloudFrameSettingKeysForVersion("2026.10.20"),
    );
    expect(payload.event_map).toEqual([prev]);
    expect(allowedFrameSettings.get("event_map")?.([prev])).toBe(true);
    expect(allowedFrameSettings.get("event_map")?.([])).toBe(true);
    expect(allowedFrameSettings.get("event_map")?.([{ event: "button", emit: "reboot" }])).toBe(false);
    expect(allowedFrameSettings.get("event_map")?.({ event: "button" })).toBe(false);
    // An empty list is a value (it clears the bindings), not "unset".
    expect(cloudFrameSettingsPayload({ event_map: [] } as never, cloudFrameSettingKeysForVersion("2026.10.20")).event_map).toEqual([]);
  });

  it("gates the frame page switch on its floor, both profiles", () => {
    // 2026.11.5: `frame_settings_on_screen`, the frame page behind the gear
    // of the settings on the frame's own screen. One floor for the Pi
    // runtime and the ESP32 firmware.
    expect([...frameSettingsOnScreenCloudFrameSettingKeys]).toEqual(["frame_settings_on_screen"]);
    expect(new Set(frameSettingsOnScreenCloudFrameSettingKeys)).toEqual(frameSettingsOnScreenFrameSettingKeys);
    expect([...esp32FrameSettingsOnScreenCloudFrameSettingKeys]).toEqual(["frame_settings_on_screen"]);
    expect(new Set(esp32FrameSettingsOnScreenCloudFrameSettingKeys)).toEqual(esp32FrameSettingsOnScreenFrameSettingKeys);
    expect(frameSettingsOnScreenCloudFrameSettingsMinVersion).toBe(frameSettingsOnScreenFrameSettingsMinVersion);
    for (const version of ["2026.11.4", "2026.11.5", "2026.12.0", "unknown", null, ""]) {
      expect(cloudFrameSupportsFrameSettingsOnScreen(version), `${version}`).toBe(
        frameSupportsFrameSettingsOnScreen(version),
      );
    }
    expect(cloudFrameSettingKeysForVersion("2026.11.4")).not.toContain("frame_settings_on_screen");
    expect(cloudFrameSettingKeysForVersion("2026.11.5")).toContain("frame_settings_on_screen");
    expect(esp32CloudFrameSettingKeysForVersion("2026.11.4")).not.toContain("frame_settings_on_screen");
    expect(esp32CloudFrameSettingKeysForVersion("2026.11.5")).toContain("frame_settings_on_screen");
    // A boolean goes as it is: off is a value, not "unset".
    const payload = cloudFrameSettingsPayload(
      { frame_settings_on_screen: false } as never,
      cloudFrameSettingKeysForVersion("2026.11.5"),
    );
    expect(payload.frame_settings_on_screen).toBe(false);
    expect(allowedFrameSettings.get("frame_settings_on_screen")?.(false)).toBe(true);
    expect(allowedFrameSettings.get("frame_settings_on_screen")?.("off")).toBe(false);
  });

  it("gates the render scale on its floor, both profiles", () => {
    // 2026.10.22: `render_scale`, what a UI from a .tsx/.jsx app is laid out
    // for (0 = automatic). One floor for the Pi runtime and the ESP32
    // firmware; both apply it on the next render.
    expect([...renderScaleCloudFrameSettingKeys]).toEqual(["render_scale"]);
    expect(new Set(renderScaleCloudFrameSettingKeys)).toEqual(renderScaleFrameSettingKeys);
    expect(renderScaleCloudFrameSettingsMinVersion).toBe("2026.10.22");
    expect(renderScaleFrameSettingsMinVersion).toBe(renderScaleCloudFrameSettingsMinVersion);
    expect(esp32SettableKeys.has("render_scale")).toBe(true);
    expect([...esp32RenderScaleCloudFrameSettingKeys]).toEqual(["render_scale"]);
    expect(new Set(esp32RenderScaleCloudFrameSettingKeys)).toEqual(esp32RenderScaleFrameSettingKeys);
    for (const version of ["2026.10.21", "2026.10.22", "2026.11.0", "unknown", null, ""]) {
      expect(cloudFrameSupportsRenderScale(version), `${version}`).toBe(frameSupportsRenderScaleSettings(version));
    }
    expect(cloudFrameSettingKeysForVersion("2026.10.21")).not.toContain("render_scale");
    expect(cloudFrameSettingKeysForVersion("2026.10.22")).toContain("render_scale");
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.21")).not.toContain("render_scale");
    expect(esp32CloudFrameSettingKeysForVersion("2026.10.22")).toContain("render_scale");
    // The form keeps the select's value as a string; the push sends a number,
    // fractions and 0 (automatic) included.
    for (const [form, sent] of [["1.5", 1.5], ["0", 0], [2, 2]] as const) {
      const payload = cloudFrameSettingsPayload({ render_scale: form } as never, cloudFrameSettingKeysForVersion("2026.10.22"));
      expect(payload.render_scale).toBe(sent);
      expect(allowedFrameSettings.get("render_scale")?.(payload.render_scale)).toBe(true);
    }
    expect(allowedFrameSettings.get("render_scale")?.(5)).toBe(false);
    expect(allowedFrameSettings.get("render_scale")?.("auto")).toBe(false);
    expect(frameSettingsRefusal({ frameosVersion: "2026.10.21", hardware: null }, { render_scale: 2 })).toEqual({
      error: "settings_need_newer_firmware",
      minFrameosVersion: "2026.10.22",
    });
    expect(frameSettingsRefusal({ frameosVersion: "2026.10.22", hardware: { platform: "esp32-s3" } }, { render_scale: 1.25 })).toBeNull();
  });

  it("gates the input batch and button roles on their floor, Pi/Linux only", () => {
    expect([...inputCloudFrameSettingKeys]).toEqual(["input_settings"]);
    expect(new Set(inputCloudFrameSettingKeys)).toEqual(inputFrameSettingKeys);
    expect(inputCloudFrameSettingsMinVersion).toBe("2026.9.23");
    expect(inputFrameSettingsMinVersion).toBe(inputCloudFrameSettingsMinVersion);
    expect(gpioButtonRolesMinVersion).toBe(inputCloudFrameSettingsMinVersion);
    expect(esp32SettableKeys.has("input_settings")).toBe(false);
    for (const version of ["2026.9.22", "2026.9.23", "2026.10.0", "unknown", null, ""]) {
      expect(cloudFrameSupportsInputSettings(version), `${version}`).toBe(frameSupportsInputSettings(version));
    }
    expect(cloudFrameSupportsInputSettings("2026.9.22")).toBe(false);
    expect(cloudFrameSupportsInputSettings("2026.9.23")).toBe(true);
    expect(cloudFrameSettingKeysForVersion("2026.9.22")).not.toContain("input_settings");
    expect(cloudFrameSettingKeysForVersion("2026.9.23")).toContain("input_settings");

    // The layouts are the events contract's, never a list of this module's own.
    expect(cloudKeyboardLayoutIds).toEqual(["us", "gb", "de", "fr", "es", "it", "sv", "da", "nb"]);
    // The device replaces the whole object, so both keys always go; an
    // unknown layout and an unset grab are their defaults.
    expect(cloudInputSettingsPayload({ keyboardLayout: "de", grabKeyboard: "true" })).toEqual({
      keyboardLayout: "de",
      grabKeyboard: true,
    });
    expect(cloudInputSettingsPayload({ keyboardLayout: "qwertz" })).toEqual({ keyboardLayout: "us", grabKeyboard: false });
    expect(cloudInputSettingsPayload("de")).toBeUndefined();
    expect(allowedFrameSettings.get("input_settings")?.({ keyboardLayout: "de", grabKeyboard: true })).toBe(true);
    expect(allowedFrameSettings.get("input_settings")?.({ keyboardLayout: "qwertz" })).toBe(false);
    expect(allowedFrameSettings.get("input_settings")?.({})).toBe(false);

    // A role rides a button only in a push built for input-batch firmware:
    // the item key is refused whole by 2026.8.31 … 2026.9.22 runtimes.
    const buttons = [
      { pin: 5, label: "A", role: "next" },
      { pin: 6, label: "B", role: "jump" },
      { pin: 7, label: "C", role: "" },
      { pin: 8, label: "D" },
    ];
    expect(cloudGpioButtonsPayload(buttons)).toEqual([
      { pin: 5, label: "A", role: "next" },
      { pin: 6, label: "B" },
      { pin: 7, label: "C" },
      { pin: 8, label: "D" },
    ]);
    expect(cloudGpioButtonsPayload(buttons, { roles: false })).toEqual([
      { pin: 5, label: "A" },
      { pin: 6, label: "B" },
      { pin: 7, label: "C" },
      { pin: 8, label: "D" },
    ]);
    const form = { gpio_buttons: buttons, input_settings: { keyboardLayout: "gb", grabKeyboard: false } };
    expect(cloudFrameSettingsPayload(form, cloudFrameSettingKeysForVersion("2026.9.22"))).toEqual({
      gpio_buttons: [
        { pin: 5, label: "A" },
        { pin: 6, label: "B" },
        { pin: 7, label: "C" },
        { pin: 8, label: "D" },
      ],
    });
    const current = cloudFrameSettingsPayload(form, cloudFrameSettingKeysForVersion("2026.9.23"));
    expect(current).toEqual({
      gpio_buttons: [
        { pin: 5, label: "A", role: "next" },
        { pin: 6, label: "B" },
        { pin: 7, label: "C" },
        { pin: 8, label: "D" },
      ],
      input_settings: { keyboardLayout: "gb", grabKeyboard: false },
    });
    for (const [key, value] of Object.entries(current)) {
      expect(allowedFrameSettings.get(key)?.(value), key).toBe(true);
    }
    // The route's verdict agrees: a role is "newer firmware" below the floor
    // and fine above it, on Linux; an ESP32 refuses the item key outright.
    const linux = (frameosVersion: string) => ({ frameosVersion, hardware: { platform: "pi" } });
    const withRole = { gpio_buttons: [{ pin: 5, label: "A", role: "next" }] };
    expect(frameSettingsRefusal(linux("2026.9.22"), withRole)).toEqual({
      error: "settings_need_newer_firmware",
      minFrameosVersion: "2026.9.23",
    });
    expect(frameSettingsRefusal(linux("2026.9.22"), { gpio_buttons: [{ pin: 5, label: "A" }] })).toBeNull();
    expect(frameSettingsRefusal(linux("2026.9.23"), withRole)).toBeNull();
    expect(frameSettingsRefusal(linux("2026.9.23"), { gpio_buttons: [{ pin: 5, label: "A", role: "jump" }] })).toEqual({
      error: "invalid_settings",
    });
    expect(frameSettingsRefusal({ frameosVersion: "2026.9.23", hardware: { platform: "esp32-s3" } }, withRole)).toEqual({
      error: "invalid_settings",
    });
  });

  it("gates a triple press, and an ESP32 map past eight rules, on the triple press's floor", () => {
    const esp32 = (frameosVersion: string) => ({ frameosVersion, hardware: { platform: "esp32-s3" } });
    const linux = (frameosVersion: string) => ({ frameosVersion, hardware: { platform: "pi" } });
    const rule = (label: string, action: string, emit: string) => ({ event: "button", match: { label, action }, emit, as: {} });
    const triple = { event_map: [rule("AI", "triplePress", "sceneSwitcher")] };
    const newer = { error: "settings_need_newer_firmware", minFrameosVersion: triplePressMinVersion };
    expect(frameSettingsRefusal(esp32("2026.11.14"), triple)).toEqual(newer);
    expect(frameSettingsRefusal(linux("2026.11.14"), triple)).toEqual(newer);
    expect(frameSettingsRefusal(esp32(triplePressMinVersion), triple)).toBeNull();
    expect(frameSettingsRefusal(linux(triplePressMinVersion), triple)).toBeNull();
    // Nine rules of no triple press: an older ESP32 keeps eight at most.
    const nine = { event_map: Array.from({ length: 9 }, (_, index) => rule(`K${index}`, "longPress", "render")) };
    expect(frameSettingsRefusal(esp32("2026.11.14"), nine)).toEqual(newer);
    expect(frameSettingsRefusal(esp32(triplePressMinVersion), nine)).toBeNull();
    expect(frameSettingsRefusal(esp32("2026.11.14"), { event_map: nine.event_map.slice(0, 8) })).toBeNull();
    expect(frameSettingsRefusal(linux("2026.11.14"), nine)).toBeNull();
    // Past the contract's twelve: invalid on any firmware.
    const thirteen = { event_map: Array.from({ length: 13 }, (_, index) => rule(`K${index}`, "press", "render")) };
    expect(frameSettingsRefusal(esp32(triplePressMinVersion), thirteen)).toEqual({ error: "invalid_settings" });
  });

  it("gates the screen lock on its floor, on every profile", () => {
    const esp32 = (frameosVersion: string) => ({ frameosVersion, hardware: { platform: "esp32-s3" } });
    const linux = (frameosVersion: string) => ({ frameosVersion, hardware: { platform: "pi" } });
    const lock = {
      event_map: [
        { event: "button", match: { label: "AI+DOWN", action: "longPress" }, emit: "screenLock", as: { keys: [[0.25, 0], [0.65, 0]] } },
      ],
    };
    const newer = { error: "settings_need_newer_firmware", minFrameosVersion: screenLockMinVersion };
    expect(frameSettingsRefusal(esp32("2026.11.16"), lock)).toEqual(newer);
    expect(frameSettingsRefusal(linux("2026.11.16"), lock)).toEqual(newer);
    expect(frameSettingsRefusal(esp32(screenLockMinVersion), lock)).toBeNull();
    expect(frameSettingsRefusal(linux(screenLockMinVersion), lock)).toBeNull();
  });

  it("gates the light on and off on its floor", () => {
    const esp32 = (frameosVersion: string) => ({ frameosVersion, hardware: { platform: "esp32-s3" } });
    const light = {
      event_map: [{ event: "button", match: { label: "LEFT+RIGHT", action: "press" }, emit: "toggleLight", as: {} }],
    };
    expect(frameSettingsRefusal(esp32("2026.12.4"), light)).toEqual({
      error: "settings_need_newer_firmware",
      minFrameosVersion: toggleLightMinVersion,
    });
    expect(frameSettingsRefusal(esp32(toggleLightMinVersion), light)).toBeNull();
  });

  it("only includes the extended batch for firmware that knows it", () => {
    expect(cloudFrameSettingKeysForVersion("2026.8.21")).toEqual([...cloudFrameSettingKeys]);
    expect(cloudFrameSettingKeysForVersion("2026.8.30")).toEqual([
      ...cloudFrameSettingKeys,
      ...extendedCloudFrameSettingKeys,
    ]);
  });

  it("converts the extended batch into the wire shapes the validators want", () => {
    const payload = cloudFrameSettingsPayload(
      {
        flip: "",
        metrics_interval: "0",
        max_http_response_bytes: "4194304",
        save_assets: { unsplash: true, openai: false, junk: "yes" },
        timezone_updater: { enabled: true, hour: "5", url: "https://evil.example/tz.json.gz" },
        control_code: {
          enabled: "true",
          position: "bottom-left",
          size: "3",
          padding: "2",
          offsetX: "-4",
          offsetY: "10",
          qrCodeColor: "#112233",
          backgroundColor: "#ffffff",
        },
        error_behavior: {
          mode: "silent_retry",
          retry_seconds: "30",
          silent_retry_forever: true,
          silent_window_minutes: 15,
          shell: "rm -rf /",
        },
      } as never,
      [...cloudFrameSettingKeys, ...extendedCloudFrameSettingKeys],
    );
    expect(payload).toEqual({
      flip: "",
      metrics_interval: 0,
      max_http_response_bytes: 4194304,
      save_assets: { unsplash: true, openai: false },
      // The URL is never the provider's to send.
      timezone_updater: { enabled: true, hour: 5 },
      control_code: {
        enabled: true,
        position: "bottom-left",
        size: 3,
        padding: 2,
        offsetX: -4,
        offsetY: 10,
        qrCodeColor: "#112233",
        backgroundColor: "#ffffff",
      },
      error_behavior: {
        mode: "silent_retry",
        retry_seconds: 30,
        silent_retry_forever: true,
        silent_window_minutes: 15,
      },
    });
    // Every value must pass the control plane's own validator, or the push
    // comes back 400 setting_not_allowed.
    for (const [key, value] of Object.entries(payload)) {
      expect(allowedFrameSettings.get(key)?.(value), `${key}`).toBe(true);
    }
  });

  it("keeps the extended keys out of the base payload", () => {
    const payload = cloudFrameSettingsPayload({ flip: "horizontal", rotate: 90 } as never);
    expect(Object.keys(payload)).toEqual(["rotate"]);
  });

  it("keeps the power keys out of the base (Pi) payload", () => {
    // The Pi runtime's CLOUD_SETTINGS_ALLOWLIST does not know the power keys
    // and refuses the WHOLE push on an unknown key.
    for (const key of cloudFrameSettingKeys) {
      expect(key.startsWith("battery_") || key.includes("sleep") || key.includes("wake")).toBe(false);
    }
    const payload = cloudFrameSettingsPayload({
      deep_sleep: true,
      rotate: 90,
    } as never);
    expect(Object.keys(payload)).toEqual(["rotate"]);
  });

  it("drops everything else from a full frame form", () => {
    const payload = cloudFrameSettingsPayload({
      debug: true,
      frame_host: "192.168.1.10",
      // A row from before frames lost their interval still holds one.
      interval: 300,
      name: "Kitchen",
      rotate: 90,
      scaling_mode: "cover",
      ssh_pass: "hunter2",
      timezone: "Europe/Tallinn",
    } as never);
    expect(Object.keys(payload).sort()).toEqual([
      "debug",
      "name",
      "rotate",
      "scaling_mode",
      "timezone",
    ]);
    // Every value must pass the control plane's own validator, or the push
    // comes back 400 setting_not_allowed.
    for (const [key, value] of Object.entries(payload)) {
      expect(allowedFrameSettings.get(key)?.(value), `${key}`).toBe(true);
    }
  });

  it("skips unset values rather than sending nulls the validator rejects", () => {
    expect(cloudFrameSettingsPayload({ name: "Kitchen" })).toEqual({
      name: "Kitchen",
    });
    expect(cloudFrameSettingsPayload({})).toEqual({});
  });

  it("coerces the numeric fields the form keeps as strings", () => {
    const payload = cloudFrameSettingsPayload({
      rotate: "90",
      wake_check_seconds: "900",
    } as never);
    expect(payload).toEqual({ rotate: 90 });
    expect(allowedFrameSettings.get("interval")).toBeUndefined();
    expect(allowedFrameSettings.get("rotate")?.(payload.rotate)).toBe(true);
  });
});

describe("the cloud frame form diffs every key it can push", () => {
  // The palette / partial-refresh / GPIO batch was rendered and sent but
  // never diffed, so Save was never offered and the 15 s sync poll wiped the
  // edit mid-typing. A far-future version returns every batch either
  // profile knows; each must be in the diff list.
  it("covers everything the Pi and ESP32 profiles send at a far-future firmware", () => {
    const diffKeys = new Set<string>(cloudFrameFormDiffKeys());
    for (const key of cloudFrameSettingKeysForVersion("9999.0.0")) {
      expect(diffKeys.has(key), `Pi key ${key} is pushed but not diffed`).toBe(true);
    }
    for (const key of esp32CloudFrameSettingKeysForVersion("9999.0.0")) {
      expect(diffKeys.has(key), `ESP32 key ${key} is pushed but not diffed`).toBe(true);
    }
    for (const key of hardwareCloudFrameSettingKeys) {
      expect(diffKeys.has(key)).toBe(true);
    }
    expect(diffKeys.has("scenes")).toBe(true);
    expect(diffKeys.has("schedule")).toBe(true);
  });
});

// A Pico W / Pico 2 W on the cloud takes the contract's `pico` profile: ten
// settings. `set_settings` refuses the WHOLE push on the first key a profile
// does not take, so one ESP32 key in a Pico's save would lose its rename with
// it. The list is the generated contract's, never one written by hand.
describe("a Pico on the cloud is sent its profile's settings, and no other", () => {
  const pico = (platform: string, frameosVersion?: string) =>
    ({ hardware: { platform }, frameos_version: frameosVersion }) as never;

  it("reads the key list off the generated contract", () => {
    expect([...picoCloudFrameSettingKeys].sort()).toEqual([...contractSettingKeys("pico")].sort());
    // What the profile is today (docs/cloud-frames-contract.json).
    expect([...picoCloudFrameSettingKeys].sort()).toEqual(
      [
        "colors",
        "debug",
        "deep_sleep",
        "deep_sleep_on_battery",
        "event_map",
        "name",
        "palette",
        "render_scale",
        "rotate",
        "timezone",
      ].sort(),
    );
    for (const key of picoCloudFrameSettingKeys) {
      expect(allowedFrameSettings.has(key), `${key} is not on the control plane's allowlist`).toBe(true);
      expect(picoCloudFrameTakesSetting(key)).toBe(true);
    }
  });

  it("takes nothing a board with a runtime, a schedule or a radio setting has", () => {
    for (const key of [
      "interval",
      "scaling_mode",
      "schedule",
      "wake_check_seconds",
      "battery_pin",
      "render_mode",
      "gpio_buttons",
      "wifi_country",
      "cpu_mode",
      "frame_settings_on_screen",
      "epaper_waveform",
      "volume",
      "metrics_interval",
    ]) {
      expect(picoCloudFrameTakesSetting(key), key).toBe(false);
    }
  });

  it("is the list a save sends for a Pico, whatever the frame runs", () => {
    for (const platform of ["pico-w", "pico-2w"]) {
      for (const version of [undefined, "2026.12.11", "9999.0.0"]) {
        const keys = cloudFrameSettingKeysToSend(pico(platform, version), "cloud");
        for (const key of keys) {
          expect(picoCloudFrameTakesSetting(key), `${key} sent to a ${platform} on ${version}`).toBe(true);
        }
        expect([...keys].sort()).toEqual([...picoCloudFrameSettingKeysForVersion(version)].sort());
      }
      // Every key the profile takes goes out once the firmware knows it.
      expect([...cloudFrameSettingKeysToSend(pico(platform, "9999.0.0"), "cloud")].sort()).toEqual(
        [...picoCloudFrameSettingKeys].sort(),
      );
    }
  });

  it("leaves the other two profiles the lists they had", () => {
    expect(cloudFrameSettingKeysToSend({ hardware: { platform: "esp32-s3" }, frameos_version: "9999.0.0" } as never, "cloud")).toEqual(
      esp32CloudFrameSettingKeysForVersion("9999.0.0"),
    );
    expect(
      cloudFrameSettingKeysToSend({ hardware: { platform: "raspberry-pi-64" }, frameos_version: "9999.0.0" } as never, "cloud"),
    ).toEqual(cloudFrameSettingKeysForVersion("9999.0.0"));
  });

  it("builds a payload of pico keys alone out of a form that holds everything", () => {
    // The cloud form keeps every field any cloud frame has; what leaves for a
    // Pico is cut by the key list, not by what the form happens to hold.
    const form = {
      name: "Hallway",
      rotate: 90,
      render_scale: 0,
      timezone: "Europe/Brussels",
      debug: true,
      deep_sleep: true,
      deep_sleep_on_battery: false,
      // ESP32 and Linux fields a Pico's firmware would refuse.
      interval: 300,
      scaling_mode: "contain",
      wake_check_seconds: 900,
      battery_pin: 4,
      render_mode: "remote",
      cpu_mode: "performance",
      metrics_interval: 60,
      frame_settings_on_screen: true,
      schedule: { events: [] },
    } as never;
    const keys = cloudFrameSettingKeysToSend(pico("pico-w", "9999.0.0"), "cloud");
    const payload = cloudFrameSettingsPayload(form, keys);
    expect(payload).toEqual({
      name: "Hallway",
      rotate: 90,
      render_scale: 0,
      timezone: "Europe/Brussels",
      debug: true,
      deep_sleep: true,
      deep_sleep_on_battery: false,
    });
    for (const key of Object.keys(payload)) {
      expect(allowedFrameSettings.get(key)?.((payload as Record<string, unknown>)[key]), key).toBe(true);
    }
  });

  it("is diffed by the form: a change to any pico key offers Save", () => {
    const diffKeys = new Set<string>(cloudFrameFormDiffKeys());
    for (const key of picoCloudFrameSettingKeys) {
      expect(diffKeys.has(key), `pico key ${key} is pushed but not diffed`).toBe(true);
    }
  });

  it("refuses a push longer than the board's message buffer, before it is queued", () => {
    // PK_CLOUD_MESSAGE_MAX: the firmware keeps one message of this many bytes.
    const header = readFileSync(
      join(__dirname, "../../../../../../embedded/pico/src/pk_cloud_session.h"),
      "utf8",
    );
    expect(Number(/#define\s+PK_CLOUD_MESSAGE_MAX\s+(\d+)/.exec(header)?.[1])).toBe(picoMaxMessageBytes);
    expect(picoSettingsMaxBytes).toBeLessThan(picoMaxMessageBytes);

    const board = pico("pico-2w", "9999.0.0");
    const rule = (label: string) => ({
      event: "button",
      match: { label, action: "longPress", note: "x".repeat(160) },
      emit: "setCurrentScene",
      as: { direction: "next" },
    });
    // Every value is within its rule (32 rules at most), and the whole is not.
    const long = { event_map: Array.from({ length: 32 }, (_, i) => rule(`K${i}`)) };
    expect(Buffer.byteLength(JSON.stringify(long))).toBeGreaterThan(picoSettingsMaxBytes);
    expect(frameSettingsRefusal(board, long)).toEqual({ error: "settings_too_large_for_device" });
    // The same map goes to a board that reads 512 KiB and to a Pi.
    expect(frameSettingsRefusal({ frameosVersion: "9999.0.0", hardware: { platform: "linux" } }, long)).toBeNull();
    // A preset's own map, a palette and the colors together are well inside.
    const usual = {
      name: "Hallway",
      rotate: 90,
      event_map: Array.from({ length: 10 }, (_, i) => ({
        event: "button",
        match: { label: "ABCDE"[i % 5], action: i < 5 ? "press" : "longPress" },
        emit: "sceneSwitcher",
        as: {},
      })),
      palette: { colors: ["#000000", "#ffffff", "#ffff00", "#ff0000", "#0000ff", "#00ff00"] },
    };
    expect(Buffer.byteLength(JSON.stringify(usual))).toBeLessThan(picoSettingsMaxBytes / 2);
    expect(frameSettingsRefusal(board, usual)).toBeNull();
  });

  it("serves the verbs the workspace still offers it, and none of the ones it hides", () => {
    // Why the Schedule panel is disabled, Assets hidden and no update, metric
    // or log is ever asked for (workspace-surfaces.test.ts "a Pico on the
    // cloud"): the profile does not serve them.
    for (const verb of ["set_scenes", "set_current_scene", "set_settings", "render", "reboot", "restart_runtime"]) {
      expect(contractProfileServes("pico", verb), verb).toBe(true);
    }
    for (const verb of ["set_schedule", "get_metrics", "get_logs", "notify_update_available", "set_display_power"]) {
      expect(contractProfileServes("pico", verb), verb).toBe(false);
    }
  });
});

describe("cloud command verbs", () => {
  it("still accepts the verbs the SPA now routes Render/Reboot/Restart to", () => {
    expect(allowedFrameCommandTypes.has("render")).toBe(true);
    expect(allowedFrameCommandTypes.has("reboot")).toBe(true);
    expect(allowedFrameCommandTypes.has("restart_runtime")).toBe(true);
  });

  it("accepts notify_update_available (the Update-firmware menu entry)", () => {
    // Advisory only: the device fetches the signed OTA manifest and verifies
    // the image itself (docs/cloud-frames.md "Signed OTA"); the queue can
    // only suggest. The hub delivers whatever the durable queue holds, so
    // this allow-list IS the gate.
    expect(allowedFrameCommandTypes.has("notify_update_available")).toBe(true);
  });
});
