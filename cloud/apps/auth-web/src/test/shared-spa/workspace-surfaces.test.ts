import { describe, expect, it } from "vitest";
import {
  addFrameFlows,
  addSceneActionIsAllowed,
  allowedAddSceneActions,
  allowedFrameMenuActions,
  allowedFrameSettingsSections,
  allowedGlobalSettingsSections,
  globalSettingsSectionIsAllowed,
  allowedFrameToolPanels,
  allowedSceneToolPanels,
  allowedSceneUtilityPanels,
  cloudDeployDevice,
  cloudDeployView,
  frameAnswersOnDemand,
  frameCapabilities,
  frameChangeDrawerKind,
  frameHasStoreScene,
  isAndroidFrame,
  isEsp32Frame,
  frameMenuActionDisabledReason,
  frameMenuActionIsAllowed,
  frameSettingsSectionIsAllowed,
  frameSupportsUsbSerialConsole,
  frameUsbConsoleHasRendererVerbs,
  deviceSupportsDisplayPower,
  displayPowerDevices,
  frameDisplayDevice,
  frameToolPanelDisabledReason,
  frameToolPanelIsAllowed,
  isAdminApiOnlyFrame,
  isEmbeddedHardwareFrame,
  isEsp32CloudFrame,
  isPicoBackendFrame,
  isPicoCloudFrame,
  isPicoFrame,
  isVirtualCloudFrame,
  isVirtualFrame,
  photosLibraryIsAvailable,
  scenesLibraryPageIsAvailable,
  scenesLibraryPageLabel,
  scenesLibraryPages,
  sceneToolPanelDisabledReason,
  sceneToolPanelIsAllowed,
} from "../../../../../../frontend/src/scenes/workspace/workspaceSurfaces";

// The shared SPA (frontend/src) renders the cloud fleet UI as well as the
// self-hosted backend and the on-device admin panel. Cloud-managed frames
// speak a four-verb protocol over an outbound WebSocket: no shell, no SSH,
// no compiled builds. Gating used to be `isCloudMode()` sprinkled across eight
// components — a deny-list, so anything new was cloud-visible by default and
// shipped a button that always errored.
//
// These tests pin the allow-list. They live here because frontend/ has no
// test runner; the module under test is free of React, kea and the DOM.

const shellSurfaces = ["terminal", "ping", "debug"] as const;

describe("cloud mode hides everything the protocol cannot do", () => {
  it("offers no Terminal, Ping or Debug frame tool", () => {
    for (const panel of shellSurfaces) {
      expect(frameToolPanelIsAllowed("cloud", panel)).toBe(false);
      expect(allowedFrameToolPanels.cloud).not.toContain(panel);
    }
  });

  it("offers no Terminal or Ping scene-tool shortcut", () => {
    for (const panel of ["terminal", "ping"] as const) {
      expect(sceneToolPanelIsAllowed("cloud", panel)).toBe(false);
    }
  });

  it("offers the Assets panel (the read-only assets_list/asset_get pair)", () => {
    expect(frameToolPanelIsAllowed("cloud", "assets")).toBe(true);
    expect(sceneToolPanelIsAllowed("cloud", "assets")).toBe(true);
  });

  it("offers no SD-card build, remote-agent, stop or archive action", () => {
    for (const action of [
      "archive",
      "buildSdCard",
      "cancelDeploy",
      "deployRemote",
      "localDeploy",
      "restartRemote",
      "stop",
    ] as const) {
      expect(frameMenuActionIsAllowed("cloud", action)).toBe(false);
    }
  });

  it("offers delete (revoke + drop the row, DELETE /api/frames/{id})", () => {
    expect(frameMenuActionIsAllowed("cloud", "delete")).toBe(true);
  });

  it("offers deploy — the ENTRY POINT, not the backend's transport", () => {
    // This list used to pin "no deploy on the cloud", reasoning from the
    // transport: there is no /deploy endpoint, no build host and no
    // fast/full distinction (cloud frames are interpreted-only). But the
    // action is what OPENS the deploy dialog, and the cloud has three
    // deploy-shaped things to put in it: the settings push + one checksummed
    // set_scenes, the notify_update_available firmware nudge, and WebSerial
    // USB provisioning for esp32 boards. Hiding the action hid all three:
    // the "…" menu had no Deploy entry, the dashboard tile was gated off,
    // and the scene sidebar's Deploy button fired a push immediately with no
    // dialog and no summary of what it would send. The dialog's CONTENTS are
    // the control plane's business — FrameDeployPlanDrawer renders its cloud
    // branch (CloudDeploySection), never the SSH/deploy-plan/SD-card UI.
    expect(frameMenuActionIsAllowed("cloud", "deploy")).toBe(true);
    expect(frameMenuActionDisabledReason("cloud", "deploy", { hardware: { platform: "esp32" } })).toBeNull();
  });

  it("links to no Remote-agent or backend-access settings section", () => {
    for (const section of ["frame-settings-agent", "frame-settings-backend"]) {
      expect(frameSettingsSectionIsAllowed("cloud", section)).toBe(false);
      expect(allowedFrameSettingsSections.cloud).not.toContain(section);
    }
    // SSH keys ARE a cloud section — not the backend's ssh host/port/user
    // (the cloud never logs in to a frame), but the account's public keys
    // the SD card builder writes onto a card for this frame.
    expect(frameSettingsSectionIsAllowed("cloud", "frame-settings-ssh")).toBe(true);
  });

  it("renders no settings section the cloud cannot save", () => {
    // The honest-surface rule: a cloud-managed frame shows the declarative
    // set_settings keys and nothing else. Every section below describes
    // something the device owns — the cloud has no verb to push it and no
    // value to show — and each one used to render as an editable field that
    // silently dropped whatever you typed, because `set_settings` refuses the
    // WHOLE push on an unknown key rather than ignoring it.
    for (const section of [
      "frame-settings-device",
      "frame-settings-network",
      "frame-settings-admin",
      "frame-settings-mountpoints",
      "frame-settings-palette",
      "frame-settings-assets",
      "frame-settings-gpio",
      "frame-settings-logs",
      "frame-settings-reboot",
      "frame-http-api-section",
      "frame-http-proxy-section",
    ]) {
      expect(frameSettingsSectionIsAllowed("cloud", section)).toBe(false);
    }
  });

  it("offers the extended-batch headings on a cloud Linux frame, not on an esp32", () => {
    // Error handling and the QR control code became cloud-saveable with the
    // 2026.8.30 batch (extendedCloudFrameSettingKeys); the panel renders them
    // under their own headings on the Pi profile — disabled with a note on
    // older firmware, but always present, so the anchor always exists.
    const esp32 = { hardware: { platform: "esp32-s3" } };
    for (const section of [
      "frame-settings-defaults",
      "frame-settings-error-behavior",
      "frame-settings-qr",
    ]) {
      expect(frameSettingsSectionIsAllowed("cloud", section)).toBe(true);
      expect(frameSettingsSectionIsAllowed("cloud", section, esp32)).toBe(false);
    }
  });

  it("keeps Power for a cloud ESP32 and denies it to everyone else", () => {
    const esp32 = { hardware: { platform: "esp32-s3" } };
    expect(frameSettingsSectionIsAllowed("cloud", "frame-settings-power", esp32)).toBe(
      true,
    );
    // A cloud Linux frame has no power profile, so the nav is empty for it —
    // the settings block is the first thing the panel draws, and a link that
    // scrolls to the top of the panel is noise.
    expect(frameSettingsSectionIsAllowed("cloud", "frame-settings-power")).toBe(
      false,
    );
    expect(
      frameSettingsSectionIsAllowed("cloud", "frame-settings-info"),
    ).toBe(false);
  });

  it("keeps only the service-key sections of the GLOBAL settings page, plus SSH public keys", () => {
    // The cloud's /account page persists service API keys
    // (account_settings via /api/settings) and the account's SSH public
    // keys for the SD card builder, and nothing else: no local account,
    // deploy defaults, build environment, font store, backend PostHog or
    // backend system info.
    expect(allowedGlobalSettingsSections.cloud).toEqual([
      "settings-services",
      "settings-ai-chat",
      "settings-ssh",
    ]);
    for (const section of [
      "settings-account",
      "settings-cloud",
      "settings-defaults",
      "settings-build-environment",
      "settings-fonts",
      "settings-posthog",
      "settings-system",
    ]) {
      expect(globalSettingsSectionIsAllowed("cloud", section)).toBe(false);
    }
    expect(globalSettingsSectionIsAllowed("cloud", "settings-services")).toBe(
      true,
    );
    // The backend keeps everything (null = all); the on-device admin never
    // mounts this page (urls.settings() routes to the frame's own panel),
    // so its list stays permissive too.
    expect(allowedGlobalSettingsSections.backend).toBeNull();
    expect(globalSettingsSectionIsAllowed("backend", "settings-ssh")).toBe(
      true,
    );
    expect(allowedGlobalSettingsSections.frameAdmin).toBeNull();
  });
});

describe("cloud mode keeps what the protocol does implement", () => {
  // allowedFrameCommandTypes in src/lib/frames.ts: reboot, render,
  // restart_runtime, set_current_scene. Reboot and restart used to be hidden
  // behind the same deny-list as deploy even though the cloud supports them.
  it("offers render, reboot, restart and rename", () => {
    for (const action of ["reboot", "rename", "render", "restart"] as const) {
      expect(frameMenuActionIsAllowed("cloud", action)).toBe(true);
    }
  });

  it("keeps the scenes, settings, preview, schedule, logs and metrics tools", () => {
    for (const panel of [
      "overview",
      "settings",
      "preview",
      "schedule",
      "logs",
      "metrics",
    ] as const) {
      expect(frameToolPanelIsAllowed("cloud", panel)).toBe(true);
    }
  });

  it("offers the Activity panel — and only the cloud does", () => {
    // The per-frame audit trail reads the cloud's audit_events table
    // (GET /api/frames/{id}/activity). The self-hosted backend and the
    // on-device admin panel keep no such ledger, so the panel would be a
    // guaranteed 404 there.
    expect(frameToolPanelIsAllowed("cloud", "activity")).toBe(true);
    expect(allowedFrameToolPanels.cloud).toContain("activity");
    expect(frameToolPanelIsAllowed("backend", "activity")).toBe(false);
    expect(frameToolPanelIsAllowed("frameAdmin", "activity")).toBe(false);
    expect(allowedSceneToolPanels.cloud).not.toContain("activity");
  });
});

// The mode allow-lists say what a control plane implements; the device
// profile says what the frame on the other end implements. A cloud-managed
// frame whose enrollment-reported hardware.platform is "esp32" historically
// answered `unsupported_verb` for schedule/settings/telemetry and
// notify_update_available; the firmware has since implemented all of them —
// notify_update_available last, via the signed cloud OTA path
// (docs/cloud-frames.md "Device profiles"; embedded/esp32/main/fos_cloud.c).
//
// The profile DISABLES those controls with an explanation - it never hides
// them (hiding made the workspace look gutted for esp32 frames). And Logs
// stay fully functional: the cloud never uses get_logs - frames push log
// batches over the hub WS and the panel reads them back from the cloud's
// store (GET /api/frames/{id}/logs).
describe("the esp32 cloud device profile", () => {
  const esp32Frame = { hardware: { platform: "esp32" } };
  const piFrame = { hardware: { platform: "pi-zero2w" } };

  it("keeps every cloud panel visible (visibility is the mode's business)", () => {
    for (const panel of [
      "overview",
      "preview",
      "schedule",
      "settings",
      "logs",
      "metrics",
    ] as const) {
      expect(frameToolPanelIsAllowed("cloud", panel)).toBe(true);
    }
  });

  it("keeps schedule and metrics enabled — the firmware speaks set_schedule and pushes metrics", () => {
    for (const panel of ["schedule", "metrics"] as const) {
      expect(frameToolPanelDisabledReason("cloud", panel, esp32Frame)).toBeNull();
      expect(sceneToolPanelDisabledReason("cloud", panel, esp32Frame)).toBeNull();
    }
  });

  it("keeps Settings enabled - the firmware persists the interval/name subset via set_settings", () => {
    expect(frameToolPanelDisabledReason("cloud", "settings", esp32Frame)).toBeNull();
    expect(sceneToolPanelDisabledReason("cloud", "settings", esp32Frame)).toBeNull();
  });

  it("keeps Logs enabled - they are pushed to the cloud, not pulled via get_logs", () => {
    expect(frameToolPanelDisabledReason("cloud", "logs", esp32Frame)).toBeNull();
    expect(sceneToolPanelDisabledReason("cloud", "logs", esp32Frame)).toBeNull();
  });

  it("never disables overview or preview", () => {
    for (const panel of ["overview", "preview"] as const) {
      expect(frameToolPanelDisabledReason("cloud", panel, esp32Frame)).toBeNull();
    }
  });

  it("keeps Rename live (the name is provider-side data, no set_settings needed); render, reboot, restart stay live", () => {
    // Renaming updates frames.name in the cloud DB — the device never has to
    // accept anything — so the esp32 profile's missing set_settings verb no
    // longer gates it (POST /api/frames/{id}/settings applies `name`
    // server-side and skips the enqueue for esp32).
    for (const action of ["reboot", "rename", "render", "restart"] as const) {
      expect(frameMenuActionIsAllowed("cloud", action)).toBe(true);
      expect(frameMenuActionDisabledReason("cloud", action, esp32Frame)).toBeNull();
    }
  });

  it("links only to the settings sections the compact form renders", () => {
    // FrameSettings replaces the whole form with a compact block plus the
    // Power section for this profile (esp32CloudProfile), so the settings
    // sub-nav must collapse to match. It used to be filtered by mode alone
    // and offered all cloud sections — most scrolling to an anchor that is
    // never rendered. The compact block itself keeps no nav entry (the old
    // "Info" link pointed at the form the panel opens on anyway).
    // Power, Colors (the firmware took the `colors` block in 2026.10.2) and
    // Palette (the colour list, 2026.10.4) — the sections CloudEsp32Sections
    // renders under their own heading.
    // Local network access too: the switch is a device verb, not a pushed setting.
    // Button actions (the frame's event map, 2026.10.20) renders on every
    // surface from the shared list below the cloud blocks, and so does Sound
    // (the volume and the mute, 2026.12.7) on a board that makes sounds.
    const esp32Sections = [
      "frame-settings-layouts",
      "frame-settings-power",
      "frame-settings-palette",
      "frame-settings-colors",
      "frame-settings-sound",
      "frame-settings-lan-access",
      "frame-settings-button-actions",
    ];
    for (const section of esp32Sections) {
      expect(frameSettingsSectionIsAllowed("cloud", section, esp32Frame), section).toBe(true);
    }
    for (const section of allowedFrameSettingsSections.cloud) {
      if (esp32Sections.includes(section)) continue;
      expect(frameSettingsSectionIsAllowed("cloud", section, esp32Frame)).toBe(false);
    }
    // A cloud Pi still gets the full form, so its nav is untouched — except
    // Power, which only the esp32 profile renders, and Palette, which a Pi
    // edits inside the Panel fieldset (no heading of its own to link).
    // And the Virtual frame section, which only a frame with no hardware has.
    for (const section of allowedFrameSettingsSections.cloud) {
      expect(frameSettingsSectionIsAllowed("cloud", section, piFrame), section).toBe(
        section !== "frame-settings-power" &&
          section !== "frame-settings-palette" &&
          section !== "frame-settings-virtual",
      );
    }
  });

  it("classifies esp32 variants by prefix", () => {
    // The old probe here (updateNotify missing from the capability set) is
    // gone for the best reason: the firmware now implements the verb via the
    // signed cloud OTA path, so the esp32 profile carries the full set.
    // Prefix matching still gates real surfaces — the Update-firmware menu
    // entry, the USB serial console, and the deploy dialog's USB setup block
    // (EmbeddedUsbSetup: status, Wi-Fi scan/provision, restart, factory
    // reset, all over WebSerial) are offered exactly to isEsp32CloudFrame
    // frames — so pin the classifier itself.
    for (const platform of ["esp32", "esp32-s3", "esp32-c3", "ESP32-S3"]) {
      expect(isEsp32CloudFrame({ hardware: { platform } }, "cloud")).toBe(true);
    }
    expect(isEsp32CloudFrame({ hardware: { platform: "pi-zero2w" } }, "cloud")).toBe(false);
    expect(isEsp32CloudFrame({ hardware: { platform: "esp32" } }, "backend")).toBe(false);
    expect(isEsp32CloudFrame(undefined, "cloud")).toBe(false);
  });

  it("leaves Pi/Linux cloud frames the full cloud surface", () => {
    for (const panel of ["schedule", "settings", "logs", "metrics"] as const) {
      expect(frameToolPanelDisabledReason("cloud", panel, piFrame)).toBeNull();
      expect(sceneToolPanelDisabledReason("cloud", panel, piFrame)).toBeNull();
    }
    expect(frameMenuActionDisabledReason("cloud", "rename", piFrame)).toBeNull();
  });

  it("treats a frame without a hardware report as full-profile", () => {
    // Backend frames have no hardware column, and the frame row may not have
    // loaded yet - the mode allow-list alone must keep gating then.
    for (const frame of [undefined, null, {}, { hardware: null }]) {
      expect(frameToolPanelDisabledReason("cloud", "schedule", frame)).toBeNull();
    }
  });

  it("only applies on the cloud control plane", () => {
    // A backend- or admin-managed ESP32 frame gets schedule/logs/settings
    // through its own channels (serial, the on-device admin), not the cloud WS.
    for (const mode of ["backend", "frameAdmin"] as const) {
      expect(frameToolPanelDisabledReason(mode, "schedule", esp32Frame)).toBeNull();
      expect(frameMenuActionDisabledReason(mode, "rename", esp32Frame)).toBeNull();
    }
  });

  it("derives the FULL capability set for esp32 — updateNotify included — and for everything else", () => {
    // notify_update_available was the last unsupported verb on the esp32
    // profile; the firmware's signed OTA path implements it now, so nothing
    // is gated. The layering stays for the next verb a profile lags on.
    const fullSet = new Set(["schedule", "settings", "logs", "metrics", "updateNotify"]);
    expect(frameCapabilities(esp32Frame, "cloud")).toEqual(fullSet);
    expect(
      frameCapabilities({ hardware: { platform: "esp32-s3" } }, "cloud"),
    ).toEqual(fullSet);
    expect(
      frameCapabilities({ hardware: { platform: "esp32-c3" } }, "cloud"),
    ).toEqual(fullSet);
    expect(frameCapabilities(piFrame, "cloud")).toEqual(fullSet);
  });

  it("offers the Update firmware action on the cloud alone, enabled for esp32 and pi", () => {
    // The menu entry enqueues notify_update_available; the backend and the
    // on-device panel have their own firmware flows (deploy drawer / local
    // deploy), so the action is cloud-only. Both cloud profiles take it:
    // the esp32 swaps its signed OTA image, the Pi runs its own signed
    // release upgrade (frameos/upgrade.nim).
    expect(frameMenuActionIsAllowed("cloud", "updateFirmware", esp32Frame)).toBe(true);
    expect(frameMenuActionDisabledReason("cloud", "updateFirmware", esp32Frame)).toBeNull();
    expect(frameMenuActionIsAllowed("cloud", "updateFirmware", piFrame)).toBe(true);
    expect(frameMenuActionDisabledReason("cloud", "updateFirmware", piFrame)).toBeNull();
    expect(frameMenuActionIsAllowed("backend", "updateFirmware")).toBe(false);
    expect(frameMenuActionIsAllowed("frameAdmin", "updateFirmware")).toBe(false);
  });

  it("offers no update to an Android frame: a new FrameOS is a new APK", () => {
    // docs/android-frame.md: the runtime travels inside the app; the device
    // answers notify_update_available `unsupported_verb`. Its platform is the
    // frame.json mode (rpios), so the display device is what tells it apart,
    // in the hello on the cloud and at the top level on a backend.
    const cloudAndroid = { hardware: { platform: "rpios", device: "android.frame" } };
    const backendAndroid = { device: "android.frame", mode: "rpios" };
    expect(isAndroidFrame(cloudAndroid)).toBe(true);
    expect(isAndroidFrame(backendAndroid)).toBe(true);
    expect(isAndroidFrame(piFrame)).toBe(false);
    expect(frameMenuActionIsAllowed("cloud", "updateFirmware", cloudAndroid)).toBe(false);
    expect(frameMenuActionIsAllowed("cloud", "updateFirmware", piFrame)).toBe(true);
    // An app cannot reboot its device: the runtime takes the verb and does
    // nothing. Restart FrameOS works, on both planes.
    for (const [mode, frame] of [["cloud", cloudAndroid], ["backend", backendAndroid]] as const) {
      expect(frameMenuActionIsAllowed(mode, "reboot", frame)).toBe(false);
      expect(frameMenuActionIsAllowed(mode, "restart", frame)).toBe(true);
    }
  });

  it("offers the display-power actions only to displays whose driver has one", () => {
    // turnOff/turnOn reach the panel through the runtime's event channel, so
    // they exist on every plane that can get an event there — the backend,
    // the on-device admin API, and the cloud's set_display_power verb — but
    // only for a display whose driver does something with them. The waveshare
    // driver is declared can_turn_on_off in the backend (that flag emits the
    // calls) while its turnOn/turnOff are empty procs, which is the case this
    // gate must keep out of the menu.
    const hyperpixel = { device: "pimoroni.hyperpixel2r" };
    const hdmi = { device: "framebuffer" };
    const epaper = { device: "waveshare.EPD_7in5_V2" };
    // A cloud-managed frame reports its display inside `hardware`, from the
    // device's own hello payload, not as a top-level field.
    const cloudHyperpixel = { hardware: { platform: "pi", device: "pimoroni.hyperpixel2r" } };

    for (const action of ["displayOff", "displayOn"] as const) {
      expect(frameMenuActionIsAllowed("backend", action, hyperpixel)).toBe(true);
      expect(frameMenuActionIsAllowed("backend", action, hdmi)).toBe(true);
      expect(frameMenuActionIsAllowed("frameAdmin", action, hyperpixel)).toBe(true);
      expect(frameMenuActionIsAllowed("cloud", action, cloudHyperpixel)).toBe(true);
      expect(frameMenuActionIsAllowed("backend", action, epaper)).toBe(false);
      expect(frameMenuActionIsAllowed("backend", action, { device: "web_only" })).toBe(false);
      // The esp32 profile answers unsupported_verb: e-paper holds its image
      // unpowered, so the firmware has nothing to switch.
      expect(frameMenuActionIsAllowed("cloud", action, esp32Frame)).toBe(false);
      // No frame, no display: the mode-level answer must not leak an entry
      // that would be sent to an unknown panel.
      expect(frameMenuActionIsAllowed("backend", action)).toBe(false);
      expect(frameMenuActionIsAllowed("cloud", action)).toBe(false);
    }

    expect(frameDisplayDevice(cloudHyperpixel)).toBe("pimoroni.hyperpixel2r");
    expect(frameDisplayDevice(hdmi)).toBe("framebuffer");
    expect(frameDisplayDevice(undefined)).toBeNull();
    expect(deviceSupportsDisplayPower(undefined)).toBe(false);
    expect(deviceSupportsDisplayPower(null)).toBe(false);
    expect([...displayPowerDevices].sort()).toEqual([
      "framebuffer",
      "pimoroni.hyperpixel2r",
      "pimoroni.hyperpixel4",
      "pimoroni.hyperpixel4_touch",
      "pimoroni.hyperpixel4sq",
      "pimoroni.hyperpixel4sq_touch",
    ]);
  });

  it("offers the USB serial console only to esp32 cloud frames", () => {
    // WebSerial log streaming is the debugging path for a board that never
    // joins WiFi. The backend/on-device planes probe frame.mode === 'embedded'
    // separately; this helper is the cloud's device-profile probe.
    expect(frameSupportsUsbSerialConsole(esp32Frame, "cloud")).toBe(true);
    expect(
      frameSupportsUsbSerialConsole(
        { hardware: { platform: "esp32-s3" } },
        "cloud",
      ),
    ).toBe(true);
    expect(frameSupportsUsbSerialConsole(piFrame, "cloud")).toBe(false);
    expect(frameSupportsUsbSerialConsole(esp32Frame, "backend")).toBe(false);
    expect(frameSupportsUsbSerialConsole(undefined, "cloud")).toBe(false);
  });

  it("offers it to a Pico thin client on both control planes, never on a device's own admin", () => {
    // The Pico firmware speaks the same `usb_api` console and is provisioned
    // over that cable, so USB is the log source that exists before the board
    // has ever been online. A backend knows its Pico by the row's
    // `embedded.platform`, the cloud by what the board said in its hello
    // (`hardware.platform`). A Pico has no on-device admin panel.
    for (const platform of ["pico-w", "pico-2w"]) {
      const backendPico = { embedded: { platform } };
      const cloudPico = { hardware: { platform } };
      expect(isPicoFrame(backendPico, "backend")).toBe(true);
      expect(isPicoBackendFrame(backendPico)).toBe(true);
      expect(isPicoCloudFrame(backendPico, "cloud")).toBe(false);
      expect(frameSupportsUsbSerialConsole(backendPico, "backend")).toBe(true);
      expect(frameSupportsUsbSerialConsole(backendPico, "cloud")).toBe(false);
      expect(frameSupportsUsbSerialConsole(backendPico, "frameAdmin")).toBe(false);

      expect(isPicoFrame(cloudPico, "cloud")).toBe(true);
      expect(isPicoCloudFrame(cloudPico, "cloud")).toBe(true);
      expect(isPicoBackendFrame(cloudPico)).toBe(false);
      expect(frameSupportsUsbSerialConsole(cloudPico, "cloud")).toBe(true);
      // `hardware` is the cloud's column: another plane does not read it.
      expect(isPicoCloudFrame(cloudPico, "backend")).toBe(false);
      expect(isPicoFrame(cloudPico, "backend")).toBe(false);
      expect(frameSupportsUsbSerialConsole(cloudPico, "backend")).toBe(false);
      expect(frameSupportsUsbSerialConsole(cloudPico, "frameAdmin")).toBe(false);
    }
    expect(isPicoFrame({ embedded: { platform: "esp32-s3" } })).toBe(false);
    expect(isPicoFrame({ embedded: { platform: "virtual" } })).toBe(false);
    expect(isPicoFrame({ hardware: { platform: "esp32" } })).toBe(false);
    expect(isPicoFrame({ hardware: { platform: "esp32" } }, "cloud")).toBe(false);
    expect(isPicoCloudFrame({ hardware: { platform: "raspberry-pi-64" } }, "cloud")).toBe(false);
    expect(isPicoFrame(undefined)).toBe(false);
  });
});

// Embedded-hardware frames (backend-managed ESP32/Pico boards, i.e.
// mode === 'embedded' with any platform except the no-hardware 'virtual')
// HIDE the surfaces whose concepts don't exist on a microcontroller: there is
// no shell to open and no SSH to ping over, no SD card to build, no FrameOS
// Remote agent, and no "stop" when the firmware IS the runtime. Everything
// the firmware's HTTP API serves — assets, logs, metrics, schedule, settings,
// reboot/restart/render/deploy — stays visible.
describe("embedded-hardware frames on the backend control plane", () => {
  const esp32Frame = { embedded: { platform: "esp32-s3" } };
  const esp32c3Frame = { embedded: { platform: "esp32-c3" } };
  const picoFrame = { embedded: { platform: "pico-w" } };
  const virtualFrame = { embedded: { platform: "virtual" } };

  it("classifies platforms", () => {
    expect(isEmbeddedHardwareFrame(esp32Frame)).toBe(true);
    expect(isEmbeddedHardwareFrame(esp32c3Frame)).toBe(true);
    expect(isEmbeddedHardwareFrame(picoFrame)).toBe(true);
    expect(isEmbeddedHardwareFrame(virtualFrame)).toBe(false);
    expect(isVirtualFrame(virtualFrame)).toBe(true);
    for (const frame of [undefined, null, {}, { embedded: null }, { embedded: {} }]) {
      expect(isEmbeddedHardwareFrame(frame)).toBe(false);
    }
  });

  it("links to no host-OS settings sections", () => {
    // FrameSettings hides these behind its isEmbeddedMode gate — a
    // microcontroller mounts nothing, rotates no host log files, and has
    // neither a configurable assets path nor reboot-behaviour knobs. Virtual
    // frames are embedded mode too, so they lose them as well.
    for (const frame of [esp32Frame, picoFrame, virtualFrame]) {
      for (const section of [
        "frame-settings-mountpoints",
        "frame-settings-assets",
        "frame-settings-logs",
        "frame-settings-reboot",
      ]) {
        expect(frameSettingsSectionIsAllowed("backend", section, frame)).toBe(false);
      }
      // The sections a microcontroller does answer for stay linked.
      expect(frameSettingsSectionIsAllowed("backend", "frame-settings-info", frame)).toBe(true);
      expect(frameSettingsSectionIsAllowed("backend", "frame-http-api-section", frame)).toBe(true);
    }
    // A Pi on the same control plane keeps all of them — except Power,
    // which only the esp32 cloud profile renders, the store-scene service
    // keys, which the panel draws only while a store scene is installed, and
    // the Virtual frame section, which only a virtual frame has.
    for (const section of allowedFrameSettingsSections.backend) {
      expect(frameSettingsSectionIsAllowed("backend", section, {})).toBe(
        section !== "frame-settings-power" &&
          section !== "frame-settings-store-scene-services" &&
          section !== "frame-settings-virtual",
      );
    }
    const withStoreScene = { scenes: [{ origin: { storeSceneId: "abc" } }] };
    expect(frameHasStoreScene(withStoreScene)).toBe(true);
    expect(frameHasStoreScene({ scenes: [{ origin: null }] })).toBe(false);
    for (const mode of ["backend", "frameAdmin"] as const) {
      expect(frameSettingsSectionIsAllowed(mode, "frame-settings-store-scene-services", withStoreScene)).toBe(true);
    }
  });

  it("opens the deploy drawer for unsaved changes wherever that drawer exists", () => {
    // One dialog per indicator: the deploy drawer lists the unsaved changes
    // itself, so only the on-device panel (no deploy dialog) keeps the
    // standalone unsaved-changes drawer.
    expect(frameChangeDrawerKind({}, true, "backend")).toBe("deploy");
    expect(frameChangeDrawerKind({}, true, "cloud")).toBe("deploy");
    expect(frameChangeDrawerKind({}, false, "backend")).toBe("deploy");
    expect(frameChangeDrawerKind({}, true, "frameAdmin")).toBe("unsaved");
    expect(frameChangeDrawerKind({}, false, "frameAdmin")).toBe("deploy");
  });

  it("hides the Terminal and Ping panels (no shell, no SSH)", () => {
    for (const panel of ["terminal", "ping"] as const) {
      expect(frameToolPanelIsAllowed("backend", panel, esp32Frame)).toBe(false);
      expect(sceneToolPanelIsAllowed("backend", panel, esp32Frame)).toBe(false);
    }
  });

  it("keeps assets, logs, metrics, schedule and settings (served by the firmware HTTP API)", () => {
    for (const panel of ["assets", "logs", "metrics", "schedule", "settings"] as const) {
      expect(frameToolPanelIsAllowed("backend", panel, esp32Frame)).toBe(true);
      expect(frameToolPanelDisabledReason("backend", panel, esp32Frame)).toBeNull();
    }
  });

  it("hides SD-card build, Remote deploy/restart and stop", () => {
    for (const action of [
      "buildSdCard",
      "deployRemote",
      "restartRemote",
      "stop",
    ] as const) {
      expect(frameMenuActionIsAllowed("backend", action, esp32Frame)).toBe(false);
      expect(frameMenuActionIsAllowed("backend", action, picoFrame)).toBe(false);
    }
  });

  it("keeps reboot, restart, render and deploy", () => {
    for (const action of ["reboot", "restart", "render", "deploy"] as const) {
      expect(frameMenuActionIsAllowed("backend", action, esp32Frame)).toBe(true);
      expect(frameMenuActionDisabledReason("backend", action, esp32Frame)).toBeNull();
    }
  });

  it("links Power for ESP32 and Pico boards, not for virtual frames", () => {
    // Both store the values in device_config. A Pico renders the section cut
    // down to deep sleep (embeddedPowerProfileFor); the nav link exists either
    // way. A backend's Pico is a backend's: the cloud reads `hardware`, and
    // its own Pico's Power link is pinned under "a Pico on the cloud" below.
    expect(frameSettingsSectionIsAllowed("backend", "frame-settings-power", esp32Frame)).toBe(true);
    expect(frameSettingsSectionIsAllowed("backend", "frame-settings-power", esp32c3Frame)).toBe(true);
    expect(frameSettingsSectionIsAllowed("backend", "frame-settings-power", picoFrame)).toBe(true);
    expect(frameSettingsSectionIsAllowed("backend", "frame-settings-power", { embedded: { platform: "pico-2w" } })).toBe(
      true,
    );
    expect(frameSettingsSectionIsAllowed("backend", "frame-settings-power", virtualFrame)).toBe(false);
    expect(frameSettingsSectionIsAllowed("cloud", "frame-settings-power", picoFrame)).toBe(false);
    expect(frameSettingsSectionIsAllowed("frameAdmin", "frame-settings-power", picoFrame)).toBe(false);
  });

  it("skips the USB shortcuts a thin-client Pico cannot answer", () => {
    // upload-scenes, scene-payload and image readback belong to an on-device
    // renderer; the Pico answers ESP_ERR_NOT_SUPPORTED, so callers go straight
    // to the control plane. The same board under the cloud is the same board.
    expect(frameUsbConsoleHasRendererVerbs(esp32Frame)).toBe(true);
    expect(frameUsbConsoleHasRendererVerbs(esp32c3Frame)).toBe(true);
    expect(frameUsbConsoleHasRendererVerbs(picoFrame)).toBe(false);
    expect(frameUsbConsoleHasRendererVerbs({ hardware: { platform: "pico-2w" } }, "cloud")).toBe(false);
    expect(frameUsbConsoleHasRendererVerbs({ hardware: { platform: "esp32-s3" } }, "cloud")).toBe(true);
    expect(frameUsbConsoleHasRendererVerbs(undefined)).toBe(true);
  });

  it("leaves virtual frames to the stricter virtual gating", () => {
    // Virtual frames additionally hide metrics and reboot/restart; the
    // embedded-hardware list must not soften that. Assets stay: the backend
    // stores them (quota-limited) and feeds them to the wasm renderer.
    expect(frameToolPanelIsAllowed("backend", "assets", virtualFrame)).toBe(true);
    expect(frameToolPanelIsAllowed("backend", "metrics", virtualFrame)).toBe(false);
    expect(frameMenuActionIsAllowed("backend", "reboot", virtualFrame)).toBe(false);
  });

  it("leaves Linux frames the full backend surface", () => {
    for (const frame of [undefined, {}, { embedded: null }]) {
      expect(frameToolPanelIsAllowed("backend", "terminal", frame)).toBe(true);
      expect(frameMenuActionIsAllowed("backend", "stop", frame)).toBe(true);
    }
  });
});

// A Pico W / Pico 2 W (a Pimoroni Inky Frame) enrolled into FrameOS Cloud.
// The cloud draws its scenes; the board pulls each picture and checks in
// after it, and once a minute while awake. Its contract profile (`pico`,
// docs/cloud-frames-contract.json `thinProfiles`) serves set_scenes,
// set_current_scene, set_settings, refresh_service_settings, get_state,
// render, scene_event, reboot and restart_runtime, and nothing else: no
// schedule, no assets, no metrics or logs on request (it pushes both at each
// check-in), no update nudge (its firmware is a .uf2 a person copies onto its
// BOOTSEL drive), no display power, no Local network access switch.
describe("a Pico on the cloud", () => {
  // What the board reports in its hello (embedded/pico/src/pk_cloud_session.c).
  const cloudPico = {
    hardware: {
      platform: "pico-w",
      hardwarePreset: "pimoroni_inky_frame_7_3",
      device: "EPD_7in3f",
      panel: "EPD_7in3f",
      width: 800,
      height: 480,
      localRenderSupported: false,
      renderMode: "remote",
    },
  };
  const cloudPico2 = {
    hardware: {
      ...cloudPico.hardware,
      platform: "pico-2w",
      hardwarePreset: "pimoroni_inky_frame_7_3_spectra",
      device: "EPD_7in3e",
      panel: "EPD_7in3e",
    },
  };

  it("is neither an ESP32 nor a virtual frame", () => {
    for (const frame of [cloudPico, cloudPico2]) {
      expect(isPicoCloudFrame(frame, "cloud")).toBe(true);
      expect(isEsp32CloudFrame(frame, "cloud")).toBe(false);
      expect(isVirtualCloudFrame(frame, "cloud")).toBe(false);
      expect(isEsp32Frame(frame)).toBe(false);
    }
  });

  it("keeps logs, settings and metrics, and loses the schedule and the update nudge", () => {
    for (const frame of [cloudPico, cloudPico2]) {
      expect(frameCapabilities(frame, "cloud")).toEqual(new Set(["logs", "settings", "metrics"]));
    }
    // The backend's Pico is not held to the cloud's profile: its backend
    // serves all of this itself.
    expect(frameCapabilities({ embedded: { platform: "pico-w" } }, "backend")).toEqual(
      new Set(["schedule", "settings", "logs", "metrics", "updateNotify"]),
    );
  });

  it("shows the Schedule panel disabled, in the Pico's own words", () => {
    // A capability the profile lacks disables the control and says why; it
    // does not hide it, so the owner learns the schedule is not there yet.
    for (const allowed of [frameToolPanelIsAllowed, sceneToolPanelIsAllowed]) {
      expect(allowed("cloud", "schedule", cloudPico)).toBe(true);
    }
    for (const reason of [
      frameToolPanelDisabledReason("cloud", "schedule", cloudPico),
      sceneToolPanelDisabledReason("cloud", "schedule", cloudPico),
    ]) {
      expect(reason).toBe("A Pico has no schedule yet.");
    }
    for (const panel of ["settings", "logs", "metrics"] as const) {
      expect(frameToolPanelIsAllowed("cloud", panel, cloudPico)).toBe(true);
      expect(frameToolPanelDisabledReason("cloud", panel, cloudPico)).toBeNull();
      expect(sceneToolPanelIsAllowed("cloud", panel, cloudPico)).toBe(true);
      expect(sceneToolPanelDisabledReason("cloud", panel, cloudPico)).toBeNull();
    }
  });

  it("hides Assets: the board holds no file anybody could list or send", () => {
    expect(frameToolPanelIsAllowed("cloud", "assets", cloudPico)).toBe(false);
    expect(sceneToolPanelIsAllowed("cloud", "assets", cloudPico)).toBe(false);
    // Every other cloud frame keeps the panel, and so does a backend's Pico
    // (the backend stores its assets and feeds them to the renderer).
    expect(frameToolPanelIsAllowed("cloud", "assets", { hardware: { platform: "esp32-s3" } })).toBe(true);
    expect(frameToolPanelIsAllowed("cloud", "assets", { hardware: { platform: "raspberry-pi-64" } })).toBe(true);
    expect(frameToolPanelIsAllowed("backend", "assets", { embedded: { platform: "pico-w" } })).toBe(true);
    // No shell on the cloud for anybody, a Pico included.
    for (const panel of shellSurfaces) {
      expect(frameToolPanelIsAllowed("cloud", panel, cloudPico)).toBe(false);
    }
  });

  it("never offers an update: the menu entry is disabled and says where the firmware is", () => {
    expect(frameMenuActionIsAllowed("cloud", "updateFirmware", cloudPico)).toBe(true);
    const reason = frameMenuActionDisabledReason("cloud", "updateFirmware", cloudPico);
    expect(reason).toContain("A Pico cannot update itself");
    expect(reason).toContain("Over USB");
    // New copy carries no em dash (docs/ui-vocabulary.md).
    expect(reason).not.toContain("\u2014");
    expect(frameToolPanelDisabledReason("cloud", "schedule", cloudPico)).not.toContain("\u2014");
  });

  it("keeps the verbs the board serves and no display power", () => {
    for (const action of ["render", "reboot", "restart", "rename", "deploy", "delete"] as const) {
      expect(frameMenuActionIsAllowed("cloud", action, cloudPico)).toBe(true);
      expect(frameMenuActionDisabledReason("cloud", action, cloudPico)).toBeNull();
    }
    // E-paper holds its picture unpowered: nothing to switch.
    for (const action of ["displayOff", "displayOn"] as const) {
      expect(frameMenuActionIsAllowed("cloud", action, cloudPico)).toBe(false);
    }
    // Backend-only machinery stays off the cloud for a Pico as for any frame.
    for (const action of ["buildSdCard", "deployRemote", "restartRemote", "stop", "archive"] as const) {
      expect(frameMenuActionIsAllowed("cloud", action, cloudPico)).toBe(false);
    }
  });

  it("has nothing to ask for on demand: metrics and logs come with each check-in", () => {
    expect(frameAnswersOnDemand(cloudPico, "cloud")).toBe(false);
    expect(frameAnswersOnDemand({ hardware: { platform: "esp32-s3" } }, "cloud")).toBe(true);
    expect(frameAnswersOnDemand({ hardware: { platform: "raspberry-pi-64" } }, "cloud")).toBe(true);
    // A backend asks its own Pico's backend, which answers.
    expect(frameAnswersOnDemand({ embedded: { platform: "pico-w" } }, "backend")).toBe(true);
    expect(frameAnswersOnDemand(undefined, "cloud")).toBe(true);
  });

  it("links only the settings sections the pico profile takes", () => {
    const linked = allowedFrameSettingsSections.cloud.filter((section) =>
      frameSettingsSectionIsAllowed("cloud", section, cloudPico),
    );
    expect([...linked].sort()).toEqual(
      [
        "frame-settings-button-actions",
        "frame-settings-colors",
        "frame-settings-layouts",
        "frame-settings-palette",
        "frame-settings-power",
        "frame-settings-telemetry",
      ].sort(),
    );
    // No Local network access switch, no sound, no Linux or ESP32 hardware.
    for (const section of [
      "frame-settings-lan-access",
      "frame-settings-local-api",
      "frame-settings-sound",
      "frame-settings-ssh",
      "frame-settings-gpio",
      "frame-settings-esp32-extended",
      "frame-settings-input",
      "frame-settings-hardware",
    ]) {
      expect(frameSettingsSectionIsAllowed("cloud", section, cloudPico)).toBe(false);
    }
    // The backend's rule did not move: its Pico's Power link is the backend's.
    expect(frameSettingsSectionIsAllowed("backend", "frame-settings-power", { embedded: { platform: "pico-w" } })).toBe(
      true,
    );
    expect(frameSettingsSectionIsAllowed("backend", "frame-settings-power", cloudPico)).toBe(false);
  });

  it("opens the deploy dialog on the scene push, with USB the only other view", () => {
    expect(cloudDeployDevice(cloudPico, "cloud")).toBe("pico");
    expect(cloudDeployDevice({ hardware: { platform: "esp32-c3" } }, "cloud")).toBe("esp32");
    expect(cloudDeployDevice({ hardware: { platform: "raspberry-pi-64" } }, "cloud")).toBe("linux");

    // A Pico: never the over-the-air view, whatever the URL asks for.
    expect(cloudDeployView("pico", "main", true)).toBe("main");
    expect(cloudDeployView("pico", undefined, true)).toBe("main");
    expect(cloudDeployView("pico", "cloudOta", true)).toBe("main");
    expect(cloudDeployView("pico", "cloudUsb", true)).toBe("cloudUsb");
    // No board ever enrolled as the frame: only the cable reaches it.
    expect(cloudDeployView("pico", "main", false)).toBe("cloudUsb");
    expect(cloudDeployView("pico", "cloudOta", false)).toBe("cloudUsb");

    // The other two devices keep what they had.
    expect(cloudDeployView("esp32", "main", true)).toBe("main");
    expect(cloudDeployView("esp32", "cloudOta", true)).toBe("cloudOta");
    expect(cloudDeployView("esp32", "cloudUsb", true)).toBe("cloudUsb");
    expect(cloudDeployView("esp32", "sdCard", true)).toBe("main");
    expect(cloudDeployView("esp32", "cloudOta", false)).toBe("cloudUsb");
    for (const view of ["main", "cloudOta", "cloudUsb", undefined]) {
      expect(cloudDeployView("linux", view, true)).toBe("main");
      expect(cloudDeployView("linux", view, false)).toBe("main");
    }
  });
});

describe("frames the backend reaches only over their admin API", () => {
  // An adopted generic Buildroot card: no FrameOS Remote on the image, no SSH
  // key or password of this backend's on it. The admin login is the whole
  // transport — "remote lite" — and the workspace is shaped like the cloud's:
  // no shell, no Remote verbs, no build artifacts; assets, fonts, service
  // keys, scenes and settings all ride the frame's own API.
  const adoptedCard = { mode: "buildroot", buildroot: { adopted: true }, agent: { agentEnabled: false } };

  it("classifies the card by the backend's frame_has_shell_access rule, inverted", () => {
    expect(isAdminApiOnlyFrame(adoptedCard)).toBe(true);
    // A card this backend wrote carries its default SSH key.
    expect(isAdminApiOnlyFrame({ mode: "buildroot", buildroot: { adopted: false } })).toBe(false);
    expect(isAdminApiOnlyFrame({ mode: "buildroot", buildroot: {} })).toBe(false);
    // Any shell of ours ends the special case.
    expect(isAdminApiOnlyFrame({ ...adoptedCard, ssh_pass: "secret" })).toBe(false);
    expect(isAdminApiOnlyFrame({ ...adoptedCard, ssh_keys: ["key-1"] })).toBe(false);
    expect(isAdminApiOnlyFrame({ ...adoptedCard, agent: { agentEnabled: true, agentRunCommands: true } })).toBe(false);
    // A Remote that may not run commands is no shell.
    expect(isAdminApiOnlyFrame({ ...adoptedCard, agent: { agentEnabled: true, agentRunCommands: false } })).toBe(true);
    // rpios and embedded frames never qualify, whatever the flag says.
    expect(isAdminApiOnlyFrame({ mode: "rpios", buildroot: { adopted: true } })).toBe(false);
    // Linked over the cloud's protocol: no shell whatever the row still holds.
    expect(isAdminApiOnlyFrame({ mode: "rpios", linked: true, ssh_keys: ["key-1"] })).toBe(true);
    expect(isAdminApiOnlyFrame({ mode: "embedded", buildroot: { adopted: true } })).toBe(false);
    for (const frame of [undefined, null, {}]) {
      expect(isAdminApiOnlyFrame(frame)).toBe(false);
    }
  });

  it("counts an Android frame, whose row says rpios, whatever keys or Remote flags it holds", () => {
    // docs/android-frame.md: an app runs neither sshd nor a Remote, so a
    // deploy over SSH failed with "No SSH private keys available".
    const android = { device: "android.frame", mode: "rpios" };
    expect(isAdminApiOnlyFrame(android)).toBe(true);
    expect(isAdminApiOnlyFrame({ ...android, ssh_keys: ["default"], ssh_pass: "secret" })).toBe(true);
    expect(isAdminApiOnlyFrame({ ...android, agent: { agentEnabled: true, agentRunCommands: true } })).toBe(true);
    expect(isAdminApiOnlyFrame({ ...android, device: "framebuffer" })).toBe(false);
    expect(frameToolPanelIsAllowed("backend", "terminal", android)).toBe(false);
    expect(frameMenuActionIsAllowed("backend", "deployRemote", android)).toBe(false);
    expect(frameMenuActionIsAllowed("backend", "deploy", android)).toBe(true);
  });

  it("hides the Terminal (an SSH session that could never connect) but keeps Ping", () => {
    expect(frameToolPanelIsAllowed("backend", "terminal", adoptedCard)).toBe(false);
    expect(sceneToolPanelIsAllowed("backend", "terminal", adoptedCard)).toBe(false);
    // The backend host pings over ICMP and HTTP; no shell involved.
    expect(frameToolPanelIsAllowed("backend", "ping", adoptedCard)).toBe(true);
    expect(sceneToolPanelIsAllowed("backend", "ping", adoptedCard)).toBe(true);
  });

  it("keeps assets, logs, metrics, schedule, settings and debug (all served over the admin API or the backend's own store)", () => {
    for (const panel of ["assets", "logs", "metrics", "schedule", "settings", "debug", "preview", "overview"] as const) {
      expect(frameToolPanelIsAllowed("backend", panel, adoptedCard)).toBe(true);
      expect(frameToolPanelDisabledReason("backend", panel, adoptedCard)).toBeNull();
    }
  });

  it("hides Deploy Remote, Restart Remote and Stop", () => {
    for (const action of ["deployRemote", "restartRemote", "stop"] as const) {
      expect(frameMenuActionIsAllowed("backend", action, adoptedCard)).toBe(false);
    }
  });

  it("keeps reboot, restart, render, deploy, the SD-card builder and the bookkeeping verbs", () => {
    // Reboot and restart ride the runtime's control verbs; deploy opens the
    // admin-API-shaped drawer; a new card is how such a frame gets a shell
    // again, so building one stays offered.
    for (const action of ["reboot", "restart", "render", "deploy", "buildSdCard", "rename", "archive", "delete", "cancelDeploy"] as const) {
      expect(frameMenuActionIsAllowed("backend", action, adoptedCard)).toBe(true);
      expect(frameMenuActionDisabledReason("backend", action, adoptedCard)).toBeNull();
    }
  });

  it("links to no Remote or reboot-cron settings section, keeps the rest", () => {
    for (const section of ["frame-settings-agent", "frame-settings-reboot"]) {
      expect(frameSettingsSectionIsAllowed("backend", section, adoptedCard)).toBe(false);
    }
    // The SSH anchor stays: the section renders its Frame host field alone.
    for (const section of allowedFrameSettingsSections.backend) {
      if (section === "frame-settings-agent" || section === "frame-settings-reboot") {
        continue;
      }
      expect(frameSettingsSectionIsAllowed("backend", section, adoptedCard)).toBe(
        section !== "frame-settings-power" &&
          section !== "frame-settings-store-scene-services" &&
          section !== "frame-settings-virtual",
      );
    }
  });

  it("only applies on the backend control plane", () => {
    // The cloud and the on-device panel gate by their own rules; the card's
    // row never reaches them with the flag anyway.
    expect(frameToolPanelIsAllowed("frameAdmin", "settings", adoptedCard)).toBe(true);
    expect(frameMenuActionIsAllowed("cloud", "restart", adoptedCard)).toBe(true);
    expect(frameSettingsSectionIsAllowed("frameAdmin", "frame-settings-info", adoptedCard)).toBe(true);
  });

  it("leaves a Buildroot card this backend wrote the full backend surface", () => {
    const ownCard = { mode: "buildroot", buildroot: { platform: "raspberry-pi-64" } };
    expect(frameToolPanelIsAllowed("backend", "terminal", ownCard)).toBe(true);
    expect(frameMenuActionIsAllowed("backend", "stop", ownCard)).toBe(true);
    expect(frameSettingsSectionIsAllowed("backend", "frame-settings-agent", ownCard)).toBe(true);
  });
});

describe("the other two control planes are unchanged", () => {
  it("keeps the backend's full surface", () => {
    for (const panel of shellSurfaces) {
      expect(frameToolPanelIsAllowed("backend", panel)).toBe(true);
    }
    expect(frameMenuActionIsAllowed("backend", "deploy")).toBe(true);
    expect(frameSettingsSectionIsAllowed("backend", "frame-settings-ssh")).toBe(
      true,
    );
  });

  it("keeps the on-device panel's shell-free surface", () => {
    expect(frameToolPanelIsAllowed("frameAdmin", "terminal")).toBe(false);
    expect(frameToolPanelIsAllowed("frameAdmin", "ping")).toBe(false);
    expect(frameToolPanelIsAllowed("frameAdmin", "assets")).toBe(true);
    expect(frameMenuActionIsAllowed("frameAdmin", "localDeploy")).toBe(true);
    expect(frameMenuActionIsAllowed("frameAdmin", "deploy")).toBe(false);
  });
});

describe("the Add scene drawer's action stack", () => {
  // "Generate scene" opens the AI chat, which the device cannot run. It is
  // offered on the on-device panel anyway and answers with where the
  // generator lives (GenerateElsewhereModal): a button the other two
  // surfaces have is easier to explain than one that is missing.
  it("offers every add-scene action on the on-device panel", () => {
    expect(addSceneActionIsAllowed("frameAdmin", "generate")).toBe(true);
    for (const action of ["blank", "splitScreen", "layout", "upload", "starred"] as const) {
      expect(addSceneActionIsAllowed("frameAdmin", action)).toBe(true);
    }
  });

  it("keeps AI generation where an AI is reachable", () => {
    expect(addSceneActionIsAllowed("backend", "generate")).toBe(true);
    expect(addSceneActionIsAllowed("cloud", "generate")).toBe(true);
  });
});

// A virtual frame on FrameOS Cloud (docs/cloud-frames.md "Virtual frames"):
// no hardware, drawn by the cloud, shown through a link. Its device runs in
// the frame hub and reports `platform: "virtual"`, so the workspace knows it
// the way it knows an ESP32: by the hardware report.
describe("virtual frames on the cloud", () => {
  const virtualFrame = { hardware: { device: "virtual", platform: "virtual" } };
  const piFrame = { hardware: { device: "framebuffer", platform: "rpios" } };

  it("is told from hardware by its report, on the cloud only", () => {
    expect(isVirtualCloudFrame(virtualFrame, "cloud")).toBe(true);
    expect(isVirtualCloudFrame(piFrame, "cloud")).toBe(false);
    expect(isVirtualCloudFrame(virtualFrame, "backend")).toBe(false);
    expect(isVirtualCloudFrame(virtualFrame, "frameAdmin")).toBe(false);
    // The backend's own virtual frame is embedded mode, and stays that.
    expect(isVirtualFrame(virtualFrame)).toBe(false);
    expect(isVirtualCloudFrame({ embedded: { platform: "virtual" } }, "cloud")).toBe(false);
    for (const frame of [undefined, null, {}, { hardware: null }]) {
      expect(isVirtualCloudFrame(frame, "cloud")).toBe(false);
    }
  });

  it("keeps the panels its device answers and hides the ones it has no body for", () => {
    for (const panel of ["overview", "settings", "preview", "schedule", "logs", "activity"] as const) {
      expect(frameToolPanelIsAllowed("cloud", panel, virtualFrame), panel).toBe(true);
    }
    // No host to chart, and no assets directory: its device answers the
    // asset write verbs `unsupported_verb`.
    for (const panel of ["metrics", "assets", "terminal", "ping"] as const) {
      expect(frameToolPanelIsAllowed("cloud", panel, virtualFrame), panel).toBe(false);
    }
    expect(sceneToolPanelIsAllowed("cloud", "assets", virtualFrame)).toBe(false);
    expect(sceneToolPanelIsAllowed("cloud", "metrics", virtualFrame)).toBe(false);
    expect(sceneToolPanelIsAllowed("cloud", "schedule", virtualFrame)).toBe(true);
    // Hardware on the cloud is untouched.
    expect(frameToolPanelIsAllowed("cloud", "assets", piFrame)).toBe(true);
    expect(frameToolPanelIsAllowed("cloud", "metrics", piFrame)).toBe(true);
  });

  it("offers no reboot, restart, firmware update or display power", () => {
    for (const action of ["reboot", "restart", "updateFirmware", "displayOff", "displayOn"] as const) {
      expect(frameMenuActionIsAllowed("cloud", action, virtualFrame), action).toBe(false);
    }
    for (const action of ["delete", "deploy", "rename", "render"] as const) {
      expect(frameMenuActionIsAllowed("cloud", action, virtualFrame), action).toBe(true);
    }
    expect(frameMenuActionIsAllowed("cloud", "reboot", piFrame)).toBe(true);
    expect(frameMenuActionIsAllowed("cloud", "updateFirmware", piFrame)).toBe(true);
  });

  it("links the settings sections it has headings for", () => {
    const linked = allowedFrameSettingsSections.cloud.filter((section) =>
      frameSettingsSectionIsAllowed("cloud", section, virtualFrame),
    );
    expect([...linked].sort()).toEqual(["frame-settings-layouts", "frame-settings-telemetry", "frame-settings-virtual"]);
  });

  it("links the Virtual frame section on the backend for a virtual frame alone", () => {
    const backendVirtual = { embedded: { platform: "virtual" } };
    expect(frameSettingsSectionIsAllowed("backend", "frame-settings-virtual", backendVirtual)).toBe(true);
    expect(frameSettingsSectionIsAllowed("backend", "frame-settings-virtual", { embedded: { platform: "esp32-s3" } })).toBe(false);
    expect(frameSettingsSectionIsAllowed("backend", "frame-settings-virtual", { mode: "rpios" })).toBe(false);
    // Without a frame in hand nobody can say it is virtual.
    expect(frameSettingsSectionIsAllowed("backend", "frame-settings-virtual")).toBe(false);
    expect(frameSettingsSectionIsAllowed("frameAdmin", "frame-settings-virtual", backendVirtual)).toBe(false);
  });
});

describe("allow-list hygiene", () => {
  // The whole point: a surface is invisible until someone lists it. Guard
  // against a mode's list silently becoming a superset of the backend's.
  it("never grants a restricted mode more than the backend has", () => {
    // The one deliberate exception: the Activity panel reads the cloud's
    // audit ledger, which the self-hosted backend does not keep. Anything
    // else cloud-only must be argued for here, not slipped in.
    const cloudOnlyFrameTools = ["activity"];
    // The other deliberate exceptions, on the device's own panel: the
    // frame's FrameOS Cloud link box and its self-upgrade, which exist only
    // where the frame itself is the server.
    const frameAdminOnlySettingsSections = ["frame-settings-cloud", "frame-settings-upgrade"];
    // And on the cloud's: the owner's log-shipping switch edits the telemetry
    // scopes of the frame's cloud link, which only the cloud holds (a
    // self-hosted backend reads a frame's logs over its own channel). And
    // local network access: only a cloud frame has the private-network block
    // it lifts (docs/lan-access.md). And Local API: words about a key the
    // cloud does not have; a backend has the key itself, under HTTP API.
    const cloudOnlySettingsSections = [
      "frame-settings-telemetry",
      "frame-settings-lan-access",
      "frame-settings-local-api",
    ];
    const lists = [
      [allowedFrameToolPanels, "frame tools", cloudOnlyFrameTools, []],
      [allowedSceneToolPanels, "scene tools", [], []],
      [allowedSceneUtilityPanels, "scene utilities", [], []],
      [allowedFrameSettingsSections, "settings sections", cloudOnlySettingsSections, frameAdminOnlySettingsSections],
      [allowedAddSceneActions, "add scene actions", [], []],
    ] as const;
    for (const [list, label, cloudOnly, frameAdminOnly] of lists) {
      for (const mode of ["cloud", "frameAdmin"] as const) {
        const extra = (list[mode] as readonly string[]).filter(
          (entry) =>
            !(list.backend as readonly string[]).includes(entry) &&
            !(mode === "cloud" && (cloudOnly as readonly string[]).includes(entry)) &&
            !(mode === "frameAdmin" && (frameAdminOnly as readonly string[]).includes(entry)),
        );
        expect(extra, `${label} allowed in ${mode} but not backend`).toEqual(
          [],
        );
      }
    }
  });

  it("lists no duplicates", () => {
    for (const list of [
      allowedFrameToolPanels,
      allowedSceneToolPanels,
      allowedSceneUtilityPanels,
      allowedFrameMenuActions,
      allowedFrameSettingsSections,
      allowedAddSceneActions,
    ]) {
      for (const entries of Object.values(list)) {
        expect(new Set(entries).size).toBe(entries.length);
      }
    }
  });
});

describe("Photos", () => {
  // The library lives on a control plane (docs/photos.md); the on-device
  // panel is one frame with nothing to browse.
  it("is a section of the backend and the cloud, not of the on-device panel", () => {
    expect(photosLibraryIsAvailable("backend")).toBe(true);
    expect(photosLibraryIsAvailable("cloud")).toBe(true);
    expect(photosLibraryIsAvailable("frameAdmin")).toBe(false);
  });

  it("offers Install photo scenes in the Add scene drawer where the library exists", () => {
    expect(addSceneActionIsAllowed("backend", "photos")).toBe(true);
    expect(addSceneActionIsAllowed("cloud", "photos")).toBe(true);
    expect(addSceneActionIsAllowed("frameAdmin", "photos")).toBe(false);
  });
});

describe("Add frame opens the flow its control plane implements", () => {
  // The cloud has no POST /api/frames/new — a frame gets there by enrolling
  // itself with a claim code — so the workspace's "Add frame" button used to
  // open the self-hosted creation form and 405 on submit. The cloud bundle
  // registers its own enrollment panel instead (claim codes, SD images, ESP32
  // flashing); everything else keeps the backend form.
  it("sends cloud mode to the enrollment panel", () => {
    expect(addFrameFlows.cloud).toBe("cloudPanel");
  });

  it("leaves the backend and the on-device panel on the creation form", () => {
    expect(addFrameFlows.backend).toBe("backendForm");
    expect(addFrameFlows.frameAdmin).toBe("backendForm");
  });
});

describe("isEsp32Frame", () => {
  // Callers that care about the DEVICE rather than the control plane: an
  // esp32 serves its own asset thumbnails from a microcontroller, so the
  // asset panel loads them one at a time instead of five.
  it("recognises a cloud-enrolled esp32 from its hardware report", () => {
    expect(isEsp32Frame({ hardware: { platform: "esp32-s3" } }, "cloud")).toBe(true);
    expect(isEsp32Frame({ hardware: { platform: "esp32" } }, "cloud")).toBe(true);
  });

  it("recognises a backend/on-device esp32 from its embedded platform", () => {
    expect(isEsp32Frame({ embedded: { platform: "esp32-s3" } }, "backend")).toBe(true);
    expect(isEsp32Frame({ embedded: { platform: "esp32-c3" } }, "frameAdmin")).toBe(true);
  });

  it("is false for everything else", () => {
    expect(isEsp32Frame({ embedded: { platform: "virtual" } }, "backend")).toBe(false);
    expect(isEsp32Frame({ hardware: { platform: "pi-zero-2" } }, "cloud")).toBe(false);
    expect(isEsp32Frame(null, "backend")).toBe(false);
    expect(isEsp32Frame(undefined, "cloud")).toBe(false);
  });

  it("does not treat a cloud hardware report as esp32 outside cloud mode", () => {
    // hardware.platform is the enrollment report; a backend frame's device
    // identity is embedded.platform.
    expect(isEsp32Frame({ hardware: { platform: "esp32-s3" } }, "backend")).toBe(false);
  });
});

describe("Scenes library", () => {
  // The pages at the top of the Scenes side panel, before a frame's
  // installed scenes. The public store comes from the linked cloud on every
  // plane; a backend also has the account's cloud drive and its own saved
  // scenes, the cloud only its drive, the on-device panel nothing of its own.
  it("lists the store first on every plane, then the private pages the plane has", () => {
    expect(scenesLibraryPages.backend).toEqual(["store", "cloud", "local", "installed"]);
    expect(scenesLibraryPages.cloud).toEqual(["store", "cloud", "installed"]);
    expect(scenesLibraryPages.frameAdmin).toEqual(["store", "installed"]);
    expect(scenesLibraryPageIsAvailable("local", "backend")).toBe(true);
    expect(scenesLibraryPageIsAvailable("local", "cloud")).toBe(false);
    expect(scenesLibraryPageIsAvailable("cloud", "frameAdmin")).toBe(false);
    expect(scenesLibraryPageIsAvailable("not-a-page", "backend")).toBe(false);
  });

  it("names the drive my cloud scenes on every plane", () => {
    expect(scenesLibraryPageLabel("store", "cloud")).toBe("Public scene store");
    expect(scenesLibraryPageLabel("cloud", "cloud")).toBe("My cloud scenes");
    expect(scenesLibraryPageLabel("cloud", "backend")).toBe("My cloud scenes");
    expect(scenesLibraryPageLabel("local", "backend")).toBe("Private local scenes");
  });
});
