// The conformance corpus (docs/cloud-frames-fixtures.json) against the cloud's
// walker of the verb contract. The Linux runtime (test_cloud_contract.nim)
// and the ESP32 firmware (test_fos_cloud_contract.c) run the same file —
// three implementations, one verdict per case.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  allContractSettingKeys,
  checkContractSettings,
  contractSettingKeys,
  contractVerbs,
  type ContractProfile,
} from "../lib/cloud-frames-contract";
import { allowedFrameCommandTypes, allowedFrameSettings, esp32SettableKeys, validateFrameSettings } from "../lib/frames";
import {
  allCloudFrameSettingKeys,
  esp32CloudFrameSettingKeysForVersion,
} from "../../../../../frontend/src/utils/cloudFrameSettings";

interface SettingsFixture {
  name: string;
  settings: Record<string, unknown>;
  expect: Record<ContractProfile, string>;
}

const fixtures = JSON.parse(
  readFileSync(new URL("../../../../../docs/cloud-frames-fixtures.json", import.meta.url), "utf8"),
) as { settings: SettingsFixture[]; verbs: { name: string; type: string; expect: string }[] };

interface ContractSettingSpec {
  profiles: Record<string, unknown>;
  parity?: { only: string; why: string };
}
interface ContractVerbSpec {
  type: string;
  scope: string | null;
  profiles: string[];
  parity?: { only: string; why: string };
}
const contract = JSON.parse(
  readFileSync(new URL("../../../../../docs/cloud-frames-contract.json", import.meta.url), "utf8"),
) as {
  profiles: string[];
  thinProfiles?: string[];
  settings: Record<string, ContractSettingSpec>;
  verbs: ContractVerbSpec[];
};
// A thin profile (the Pico: a board its plane draws for) takes a declared
// subset and is no plane to be at parity with: the gap is counted between the
// profiles that run scenes.
const thinProfiles = new Set(contract.thinProfiles ?? []);
const fullProfiles = contract.profiles.filter((profile) => !thinProfiles.has(profile));
const everyProfile = ["linux", "esp32", "pico"] as const;

// Every non-test, non-generated source the cloud queues commands from. A
// verb is "issued" when some code path names it as a command type.
function providerSources(): string[] {
  const roots = [
    new URL("../../app/api/", import.meta.url),
    new URL("../lib/", import.meta.url),
    new URL("../../../frame-hub/src/", import.meta.url),
    new URL("../../../../packages/mcp/src/", import.meta.url),
  ];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "test") walk(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$|\.gen\.ts$/.test(entry.name)) {
        out.push(readFileSync(full, "utf8"));
      }
    }
  };
  for (const root of roots) walk(fileURLToPath(root));
  return out;
}

describe("settings parity between the device planes", () => {
  // docs/convergence-todo.md item 6: a key one plane accepts and the other
  // does not is the measured parity gap, and every such key must say why.
  it("every single-plane key carries a parity reason, and no both-planes key does", () => {
    const every = new Set(fullProfiles);
    for (const [name, spec] of Object.entries(contract.settings)) {
      const present = Object.keys(spec.profiles).filter((profile) => !thinProfiles.has(profile));
      const isSingle = present.length !== every.size;
      if (isSingle) {
        expect(spec.parity, `${name} is single-plane without a parity entry`).toBeDefined();
        expect(present, name).toEqual([spec.parity!.only]);
        expect(spec.parity!.why.trim().length, name).toBeGreaterThanOrEqual(20);
      } else {
        expect(spec.parity, `${name} is both-planes and must not carry parity`).toBeUndefined();
      }
    }
  });

  it("the gap does not grow past today's measurement", () => {
    const counts: Record<string, number> = {};
    for (const spec of Object.values(contract.settings)) {
      if (spec.parity) counts[spec.parity.only] = (counts[spec.parity.only] ?? 0) + 1;
    }
    // 9 since `device` (2026.9.22): the display driver, Linux-only until the
    // ESP32 can check a pushed panel against its board (convergence-todo §6).
    // 10 since `input_settings` (2026.9.23): keyboard layout + grab, and the
    // chip has no keyboard or pointer at all (events contract hosts.esp32).
    expect(counts.linux ?? 0).toBeLessThanOrEqual(10);
    // esp32 9 since `buzzer_pin` + `buzzer_tone_hz` (2026.10.12): the
    // button-press tone lives in the ESP32 button task, and no Pi preset has a
    // buzzer. 10 since `voice_chat` (2026.10.20): the LEFT+RIGHT microphone
    // chord lives in the ESP32 firmware (docs/voice-chat.md); no Pi frame
    // has a microphone path. 13 with that microphone's three pins
    // (`mic_clk_pin`, `mic_data_pin`, `mic_pwr_pin`, the same release). 15
    // with the status LED (`led_pin`, `led_type`: the board LED that follows
    // the ESP32 buzzer's notes, fos_led.c; no Pi preset has one). 16 with
    // `touch_beep` (2026.11.6): the click of a press on an ESP32's e-paper
    // glass; no Pi frame has an e-paper touch panel with a buzzer. 18 with
    // `cpu_mode` (2026.11.7): the chip's clock, set at boot. 19 with
    // `render_mode` (2026.11.7): where the scenes run
    // (docs/server-rendering.md); a Pi always renders on its own runtime.
    // 20 with `click_sounds` (2026.11.15): silent or the buzzer's own clicks,
    // the same buzzer path; a Pi has no buzzer. 19 again when `cpu_mode` went
    // both-planes (2026.11.15: a Pi's CPU governor, cpu_governor.nim). 22
    // with `brightness`, `dim_after_seconds`, `dim_brightness` (2026.11.16):
    // the glass's brightness lives in the ESP32 display drivers and the
    // Linux runtime has no backlight control yet. 23 with `auto_rotate`
    // (2026.11.17): the accelerometer is read by the ESP32 firmware, and no
    // Pi preset has one. 29 with the USB disk's six (`usb_folder`,
    // `usb_file`, `usb_replug_ms`, `usb_inks`, `usb_width`, `usb_height`,
    // 2026.12.2): the board is a USB stick through the S3's own USB port; a
    // Pi drives such a display over the network instead (drivers/samsungEmdx).
    // 30 with `sleep_mark` (2026.12.3): the moon a deep-sleeping e-paper frame
    // draws over its picture; a Pi never sleeps. 34 with the USB disk's
    // Samsung EMDX on the network, `picture_via`, `emdx_host`, `emdx_pin`,
    // `emdx_standby` (2026.12.7): a Pi's EMDX is a display driver of its own,
    // set on a backend by device_config. 35 with `dim_render_seconds`
    // (2026.12.8): how often the dimmed glass is drawn, with the ESP32's idle
    // dim above. 36 with `partial_refresh` (2026.12.10): the
    // types of the ESP32's own waveform for one panel.
    expect(counts.esp32 ?? 0).toBeLessThanOrEqual(36);
  });
});

describe("verb parity between the device planes", () => {
  // Same rule as the settings keys: a verb one plane refuses with
  // unsupported_verb must say why, and a both-planes verb must not.
  it("every verb names its profiles, single-plane ones with a parity reason", () => {
    const every = new Set(contract.profiles);
    for (const verb of contract.verbs) {
      expect(verb.profiles.length, verb.type).toBeGreaterThan(0);
      for (const profile of verb.profiles) expect(every.has(profile), `${verb.type}: ${profile}`).toBe(true);
      const full = verb.profiles.filter((profile) => !thinProfiles.has(profile));
      if (full.length !== fullProfiles.length) {
        expect(verb.parity, `${verb.type} is single-plane without a parity entry`).toBeDefined();
        expect(full, verb.type).toEqual([verb.parity!.only]);
        expect(verb.parity!.why.trim().length, verb.type).toBeGreaterThanOrEqual(20);
      } else {
        expect(verb.parity, `${verb.type} is both-planes and must not carry parity`).toBeUndefined();
      }
    }
  });

  // The other half of "no dead verbs": every verb the planes implement is
  // actually issued by some provider code path — either a dedicated one
  // (`type: "get_state"`) or the generic owner command route's allowlist.
  // get_state and get_logs sat in the table for weeks with both planes
  // implementing and testing them and nothing on the cloud ever sending one.
  it("every contract verb is issued by the cloud", () => {
    const sources = providerSources();
    expect(sources.length).toBeGreaterThan(20);
    // A quoted verb name in provider source: `type: "reboot"`, or the verb
    // handed to a helper (`runAssetWriteCommand(db, …, "asset_mkdir", …)`).
    // Backticks are deliberately not quotes here — prose in comments cites
    // verbs that way, and a comment is not an issuer.
    const literal = (verb: string) =>
      sources.some((source) => new RegExp(`["']${verb}["']`).test(source));
    for (const verb of contract.verbs) {
      const issued = literal(verb.type) || allowedFrameCommandTypes.has(verb.type);
      expect(issued, `${verb.type} is implemented by every device plane and sent by nobody`).toBe(true);
    }
    // The two the review found dead now have dedicated paths (the /states
    // route and the Logs panel's ring pull), not just allowlist entries.
    expect(literal("get_state")).toBe(true);
    expect(literal("get_logs")).toBe(true);
  });
});

describe("cloud verb contract fixtures", () => {
  it("has cases", () => {
    expect(fixtures.settings.length).toBeGreaterThan(50);
  });

  it("names every profile the fixtures are held to, and a thin profile takes nothing a full one does not", () => {
    expect([...everyProfile].sort()).toEqual([...contract.profiles].sort());
    for (const [name, spec] of Object.entries(contract.settings)) {
      const present = Object.keys(spec.profiles);
      if (present.some((profile) => thinProfiles.has(profile))) {
        expect(present.some((profile) => !thinProfiles.has(profile)), name).toBe(true);
      }
    }
    for (const verb of contract.verbs) {
      if (verb.profiles.some((profile) => thinProfiles.has(profile))) {
        expect(verb.profiles.some((profile) => !thinProfiles.has(profile)), verb.type).toBe(true);
      }
    }
  });

  for (const profile of everyProfile) {
    it(`gives the contract's verdict on every settings case (${profile})`, () => {
      for (const fixture of fixtures.settings) {
        const verdict = checkContractSettings(fixture.settings, profile) ?? "ok";
        expect(verdict, `${fixture.name} [${profile}]`).toBe(fixture.expect[profile]);
      }
    });
  }

  it("validateFrameSettings with a profile is the device's verdict", () => {
    for (const fixture of fixtures.settings) {
      for (const profile of everyProfile) {
        const result = validateFrameSettings(fixture.settings, profile);
        const verdict = result.error ?? "ok";
        expect(verdict, `${fixture.name} [${profile}]`).toBe(fixture.expect[profile]);
      }
    }
  });

  it("a value some profile accepts passes the client-facing allowlist, one nobody accepts fails it", () => {
    for (const fixture of fixtures.settings) {
      const accepted = Object.values(fixture.expect).some((v) => v === "ok");
      const keys = Object.keys(fixture.settings);
      const key = keys[0];
      if (keys.length !== 1 || key === undefined) continue;
      const check = allowedFrameSettings.get(key);
      const anyProfileTakesKey = Object.values(fixture.expect).some((v) => v !== "setting_not_allowed");
      if (!anyProfileTakesKey) {
        expect(check, `${fixture.name}: ${key} must not be allowlisted`).toBeUndefined();
        continue;
      }
      if (!check) {
        // Companion keys are attached by the cloud, never sent by a client.
        expect(key, fixture.name).toBe("timezone_data");
        continue;
      }
      // A single-key push that no profile takes as-is either fails the value
      // check or needs its companion (timezone_data alone).
      if (!accepted) {
        expect(check(fixture.settings[key]), fixture.name).toBe(false);
      }
    }
  });

  it("the client-facing lists are the contract's profiles", () => {
    expect(new Set(allowedFrameSettings.keys())).toEqual(new Set(allContractSettingKeys()));
    expect(new Set(esp32SettableKeys)).toEqual(new Set(contractSettingKeys("esp32")));
    expect(new Set(allCloudFrameSettingKeys)).toEqual(new Set(allContractSettingKeys()));
    // A fully current ESP32 can be sent exactly its profile.
    expect(new Set(esp32CloudFrameSettingKeysForVersion("2099.1.1"))).toEqual(new Set(contractSettingKeys("esp32")));
  });

  it("every command the provider may queue is a contract verb, and the classic non-verbs are not", () => {
    const verbs = new Set<string>(contractVerbs.map((verb) => verb.type));
    for (const type of allowedFrameCommandTypes) {
      expect(verbs.has(type), type).toBe(true);
    }
    for (const fixture of fixtures.verbs) {
      if (fixture.expect === "unknown_verb") {
        expect(verbs.has(fixture.type), fixture.name).toBe(false);
      }
    }
    expect(contractVerbs.find((verb) => (verb.type as string) === "get_logs")?.scope).toBe("telemetry:logs");
  });
});
