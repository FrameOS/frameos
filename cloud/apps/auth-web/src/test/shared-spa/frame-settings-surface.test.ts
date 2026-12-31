import { describe, expect, it } from "vitest";
import {
  cloudFrameSettingsSurfaces,
  embeddedPowerProfileFor,
  frameSettingsNavAnchorsForMode,
  frameSettingsNavDrift,
  frameSettingsSectionRenders,
  frameSettingsSections,
  frameSettingsSurfaceFor,
  isCloudFrameSettingsSurface,
  surfacesForWorkspaceMode,
  type FrameSettingsSurface,
} from "../../../../../../frontend/src/scenes/frame/panels/FrameSettings/frameSettingsSurface";
import {
  allowedFrameSettingsSections,
  frameSettingsSectionIsAllowed,
  type WorkspaceMode,
} from "../../../../../../frontend/src/scenes/workspace/workspaceSurfaces";

// FrameSettings.tsx used to be one 4,300-line component whose surface gating
// was forty nested ternaries over `cloudProfile`, `esp32CloudProfile`,
// `inFrameAdminMode` and `hideForCloud`. Nobody could read it, and it drifted:
// commit 97c8c750 swept the cloud's "SSH keys" section into the
// `!cloudProfile` branch, so the settings nav offered a link to an anchor no
// cloud frame rendered — and a cloud frame's SD-card keys could not be edited
// at all. That is the bug this file exists to make impossible.
//
// frameSettingsSurface.ts is now the panel's only gate. These tests pin it
// against the nav list in workspaceSurfaces.ts, in both directions.

const modes: WorkspaceMode[] = ["backend", "frameAdmin", "cloud"];
const surfaces: FrameSettingsSurface[] = [
  "backend",
  "frameAdmin",
  "cloudLinux",
  "cloudEsp32",
  "cloudVirtual",
  "cloudPico",
];

describe("the settings nav and the settings panel agree", () => {
  for (const mode of modes) {
    it(`${mode}: every nav link points at a section this mode renders`, () => {
      expect(frameSettingsNavDrift(mode).extra).toEqual([]);
    });

    it(`${mode}: every linkable section the panel renders has a nav link`, () => {
      // A section may opt out with `nav: []` — that is a decision, and it has
      // to be written down in `navNote` next to it, not discovered by
      // scrolling a component.
      expect(frameSettingsNavDrift(mode).missing).toEqual([]);
    });

    it(`${mode}: the two lists are exactly equal`, () => {
      expect([...frameSettingsNavAnchorsForMode(mode)].sort()).toEqual(
        [...allowedFrameSettingsSections[mode]].sort(),
      );
    });
  }
});

describe("the section table is well formed", () => {
  it("has a unique key per section", () => {
    const keys = frameSettingsSections.map((section) => section.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("renders every section on at least one surface", () => {
    for (const section of frameSettingsSections) {
      expect(section.surfaces.length, `${section.key} renders nowhere`).toBeGreaterThan(0);
    }
  });

  it("links a section only on a surface that renders it", () => {
    for (const section of frameSettingsSections) {
      for (const surface of section.nav ?? []) {
        expect(
          section.surfaces.includes(surface),
          `${section.key} is linked on ${surface} but not rendered there`,
        ).toBe(true);
      }
    }
  });

  it("explains every section that renders without a nav link", () => {
    for (const section of frameSettingsSections) {
      if (section.anchor && section.nav?.length === 0) {
        expect(section.navNote, `${section.key} opts out of the nav without saying why`).toBeTruthy();
      }
    }
  });

  it("gives an anchor to every section a nav could link", () => {
    for (const section of frameSettingsSections) {
      if (!section.anchor) {
        expect(section.nav ?? [], `${section.key} has no anchor but claims nav links`).toEqual([]);
      }
    }
  });
});

describe("surfaces", () => {
  it("resolves a cloud-managed ESP32 to its own narrower surface", () => {
    const esp32 = { managed_by: "cloud", hardware: { platform: "esp32-s3" } };
    expect(frameSettingsSurfaceFor("cloud", esp32 as never)).toBe("cloudEsp32");
    expect(frameSettingsSurfaceFor("cloud", { hardware: { platform: "raspberry-pi-64" } } as never)).toBe(
      "cloudLinux",
    );
    expect(frameSettingsSurfaceFor("backend", null)).toBe("backend");
    expect(frameSettingsSurfaceFor("frameAdmin", null)).toBe("frameAdmin");
  });

  it("resolves a cloud virtual frame to its own short panel", () => {
    const virtual = { hardware: { platform: "virtual" } };
    expect(frameSettingsSurfaceFor("cloud", virtual as never)).toBe("cloudVirtual");
    // The same report on another plane means nothing: a backend's virtual
    // frame is embedded mode, and draws the backend's own section.
    expect(frameSettingsSurfaceFor("backend", virtual as never)).toBe("backend");
  });

  it("resolves a Pico on the cloud to its own surface", () => {
    for (const platform of ["pico-w", "pico-2w"]) {
      const pico = { managed_by: "cloud", hardware: { platform, localRenderSupported: false, renderMode: "remote" } };
      expect(frameSettingsSurfaceFor("cloud", pico as never)).toBe("cloudPico");
    }
    // A backend's Pico is embedded mode on the backend's own surface, and the
    // cloud's `hardware` report means nothing there.
    expect(frameSettingsSurfaceFor("backend", { hardware: { platform: "pico-w" } } as never)).toBe("backend");
    expect(frameSettingsSurfaceFor("backend", { embedded: { platform: "pico-w" } } as never)).toBe("backend");
    // What the form calls "a cloud frame": every surface the cloud reaches.
    expect([...cloudFrameSettingsSurfaces].sort()).toEqual([...surfacesForWorkspaceMode.cloud].sort());
    for (const surface of surfaces) {
      expect(isCloudFrameSettingsSurface(surface), surface).toBe(surface.startsWith("cloud"));
    }
  });

  it("covers every surface with the mode that reaches it", () => {
    const reachable = new Set(modes.flatMap((mode) => surfacesForWorkspaceMode[mode]));
    expect([...reachable].sort()).toEqual([...surfaces].sort());
  });
});

describe("what each surface may render", () => {
  it("gives a cloud virtual frame its link and size, and nothing a panel or a board has", () => {
    const rendered = frameSettingsSections
      .filter((section) => frameSettingsSectionRenders(section.key, "cloudVirtual"))
      .map((section) => section.key);
    expect(rendered).toEqual(["cloud-base", "cloud-service-settings", "layouts", "cloud-telemetry", "cloud-virtual"]);
    // The cloud's section is the cloud's alone; the backend keeps its own
    // under the same heading.
    expect(frameSettingsSectionRenders("cloud-virtual", "cloudLinux")).toBe(false);
    expect(frameSettingsSectionRenders("cloud-virtual", "cloudEsp32")).toBe(false);
    expect(frameSettingsSectionRenders("cloud-virtual", "backend")).toBe(false);
    expect(frameSettingsSectionRenders("virtual-frame", "backend")).toBe(true);
    expect(frameSettingsSectionRenders("virtual-frame", "cloudVirtual")).toBe(false);
  });

  it("gives a cloud Pico what its profile takes, and nothing a board with a runtime has", () => {
    // The contract's `pico` profile: name, rotate, render_scale, timezone,
    // debug, palette, colors, event_map, deep_sleep, deep_sleep_on_battery.
    // The rest is the cloud's own (service keys, layouts, telemetry).
    const rendered = frameSettingsSections
      .filter((section) => frameSettingsSectionRenders(section.key, "cloudPico"))
      .map((section) => section.key);
    expect([...rendered].sort()).toEqual(
      [
        "cloud-pico-base",
        "cloud-pico-power",
        "cloud-pico-palette",
        "cloud-service-settings",
        "layouts",
        "cloud-telemetry",
        "colors",
        "button-actions",
      ].sort(),
    );
    // Its three own rows are its alone.
    for (const key of ["cloud-pico-base", "cloud-pico-power", "cloud-pico-palette"]) {
      for (const surface of surfaces) {
        expect(frameSettingsSectionRenders(key, surface), `${key} on ${surface}`).toBe(surface === "cloudPico");
      }
    }
    // Nothing of the other cloud surfaces' device sections: no ESP32 pins or
    // power fields, no Linux hardware, no SSH keys, no Local network access.
    for (const key of [
      "cloud-base",
      "cloud-esp32-power",
      "cloud-ssh-keys",
      "cloud-virtual",
      "lan-access",
      "embedded-power",
      "palette",
    ]) {
      expect(frameSettingsSectionRenders(key, "cloudPico"), `${key} on cloudPico`).toBe(false);
    }
  });

  it("links every section a cloud Pico's panel draws, and no other", () => {
    // The nav is per frame (workspaceSurfaces.frameSettingsSectionIsAllowed);
    // the panel is per surface (the table). For a Pico the two must name the
    // same anchors, or the nav offers a link to nothing.
    const pico = { hardware: { platform: "pico-w" } };
    const linked = allowedFrameSettingsSections.cloud.filter((anchor) =>
      frameSettingsSectionIsAllowed("cloud", anchor, pico),
    );
    const drawn = frameSettingsSections
      .filter((section) => section.anchor && (section.nav ?? section.surfaces).includes("cloudPico"))
      .map((section) => section.anchor as string);
    expect([...new Set(linked)].sort()).toEqual([...new Set(drawn)].sort());
  });

  it("keeps SSH keys on a cloud Linux frame and off a cloud ESP32", () => {
    // The regression above: the account's SSH keys are written into SD cards
    // built for a cloud Linux frame, so the section belongs there. An ESP32 is
    // flashed, not imaged, and has no sshd.
    expect(frameSettingsSectionRenders("cloud-ssh-keys", "cloudLinux")).toBe(true);
    expect(frameSettingsSectionRenders("cloud-ssh-keys", "cloudEsp32")).toBe(false);
    expect(frameSettingsSectionRenders("cloud-ssh-keys", "backend")).toBe(false);
  });

  it("keeps Power off a cloud Linux frame", () => {
    // The Pi runtime's CLOUD_SETTINGS_ALLOWLIST has no power keys, and
    // set_settings refuses the whole push on the first unknown key.
    expect(frameSettingsSectionRenders("cloud-esp32-power", "cloudLinux")).toBe(false);
    expect(frameSettingsSectionRenders("cloud-esp32-power", "cloudEsp32")).toBe(true);
  });

  it("keeps the device-owned sections off both cloud surfaces", () => {
    for (const key of [
      "device-settings",
      "network",
      "mountpoints",
      "palette",
      "assets",
      "logs",
      "reboot",
      "http-api",
      "https-proxy",
      "backend-access",
      "frame-admin-panel",
      "ssh",
      "remote-agent",
    ]) {
      expect(frameSettingsSectionRenders(key, "cloudLinux"), `${key} on cloudLinux`).toBe(false);
      expect(frameSettingsSectionRenders(key, "cloudEsp32"), `${key} on cloudEsp32`).toBe(false);
      expect(frameSettingsSectionRenders(key, "cloudPico"), `${key} on cloudPico`).toBe(false);
    }
  });

  it("keeps SSH and the remote agent off the on-device panel", () => {
    // The frame is the thing being administered; it does not SSH into itself.
    expect(frameSettingsSectionRenders("ssh", "frameAdmin")).toBe(false);
    expect(frameSettingsSectionRenders("remote-agent", "frameAdmin")).toBe(false);
  });

  it("renders and links local network access on cloud frames only", () => {
    // Standalone and backend-managed frames have no block to lift.
    for (const surface of surfaces) {
      const cloud = surface === "cloudLinux" || surface === "cloudEsp32";
      expect(frameSettingsSectionRenders("lan-access", surface), surface).toBe(cloud);
    }
    for (const mode of modes) {
      const sections: readonly string[] = allowedFrameSettingsSections[mode];
      expect(sections.includes("frame-settings-lan-access"), mode).toBe(mode === "cloud");
    }
  });
});

describe("which Power controls an embedded board gets", () => {
  it("gives an ESP32 every control, and an embedded frame with no platform is one", () => {
    expect(embeddedPowerProfileFor("esp32-s3")).toBe("esp32");
    expect(embeddedPowerProfileFor("esp32-c3")).toBe("esp32");
    expect(embeddedPowerProfileFor(undefined)).toBe("esp32");
    expect(embeddedPowerProfileFor("")).toBe("esp32");
  });

  it("gives a Pico deep sleep alone", () => {
    // The Pico firmware cuts the board's power between renders (always, or
    // only with no USB power present) and implements nothing else: no
    // wake-check interval, no battery ADC pin, divider or enable pin. The
    // section used to be hidden for the whole family on the grounds that the
    // firmware "implements none of this".
    expect(embeddedPowerProfileFor("pico-w")).toBe("pico");
    expect(embeddedPowerProfileFor("pico-2w")).toBe("pico");
  });

  it("gives a virtual frame no Power section", () => {
    expect(embeddedPowerProfileFor("virtual")).toBeNull();
  });

  it("is a backend-only section", () => {
    expect(frameSettingsSectionRenders("embedded-power", "backend")).toBe(true);
    // A cloud Pico's Power block is a row of its own (cloud-pico-power): the
    // same control over the cloud's keys, not the backend's device_config.
    for (const surface of ["frameAdmin", "cloudLinux", "cloudEsp32", "cloudPico"] as const) {
      expect(frameSettingsSectionRenders("embedded-power", surface)).toBe(false);
    }
    expect(frameSettingsSectionRenders("cloud-pico-power", "cloudPico")).toBe(true);
  });
});
