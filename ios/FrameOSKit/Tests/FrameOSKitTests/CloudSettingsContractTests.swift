import Foundation
import Testing
@testable import FrameOSKit

/// The generated cloud settings table decodes, and gates keys by profile and
/// firmware the way the SPA's cloudFrameSettings.ts does.
@Suite struct CloudSettingsContractTests {
    @Test func tableDecodesAndGatesKeys() throws {
        let contract = CloudSettingsContract.shared
        #expect(contract.profiles["linux"] != nil && contract.profiles["esp32"] != nil)

        let oldLinux = contract.keys(profile: "linux", frameosVersion: "2026.8.1")
        #expect(oldLinux.contains("rotate") && !oldLinux.contains("interval"))
        #expect(!oldLinux.contains("render_scale"))

        let newLinux = contract.keys(profile: "linux", frameosVersion: "2026.11.6")
        #expect(newLinux.contains("render_scale") && newLinux.contains("flip"))
        #expect(!newLinux.contains("deep_sleep"))

        let esp32 = contract.keys(profile: "esp32", frameosVersion: "2026.11.6")
        #expect(esp32.contains("deep_sleep") && !esp32.contains("flip"))
        // Companion keys ride along with their key, never on their own.
        #expect(!esp32.contains("timezone_data"))

        // No version reported: only the ungated keys; a dev build: all.
        #expect(!contract.keys(profile: "linux", frameosVersion: nil).contains("render_scale"))
        #expect(contract.keys(profile: "linux", frameosVersion: "dev-build").contains("render_scale"))

        #expect(contract.options("rotate").compactMap(\.intValue) == [0, 90, 180, 270])
    }

    @Test func frameProfiles() {
        let esp = Frame(raw: ["id": "a", "hardware": ["platform": "esp32-s3"], "frameos_version": "2026.11.6"])
        let pi = Frame(raw: ["id": "b", "hardware": ["platform": "buildroot"], "frameos_version": "2026.11.6"])
        #expect(CloudSettingsContract.profile(for: esp) == "esp32")
        #expect(CloudSettingsContract.profile(for: pi) == "linux")
    }

    func service(_ kind: PlaneKind) -> FrameOSService {
        let account = kind == .cloud
            ? Account(kind: .cloud, baseURL: Account.defaultCloudURL, email: "")
            : Account(kind: .backend, baseURL: URL(string: "http://b")!, email: "", projectId: 1)
        return FrameOSService(client: APIClient(account: account, credentials: AccountCredentials()))
    }

    /// A Pico on FrameOS Cloud (the contract's thin `pico` profile): the
    /// cloud refuses a whole push with one key the profile does not take, so
    /// the form offers the profile's keys alone, and the page only what the
    /// board serves.
    @Test func aPicoOnTheCloudTakesItsOwnProfile() throws {
        let contract = CloudSettingsContract.shared
        let pico = Frame(raw: [
            "id": "p", "frameos_version": "2026.12.11",
            "hardware": ["platform": "pico-2w", "hardwarePreset": "pimoroni_inky_frame_7_3_pico2", "device": "EPD_7in3f",
                         "panel": "EPD_7in3f", "width": 800, "height": 480, "localRenderSupported": false, "renderMode": "remote"],
        ])
        #expect(pico.isPico && pico.isEmbedded)
        #expect(CloudSettingsContract.profile(for: pico) == "pico")
        #expect(CloudSettingsContract.profile(for: Frame(raw: ["id": "q", "hardware": ["platform": "Pico-W"]])) == "pico")
        // Its keys need no firmware floor: a board that said no version takes them too.
        let keys: Set<String> = ["name", "rotate", "render_scale", "timezone", "debug", "palette", "colors", "event_map",
                                 "deep_sleep", "deep_sleep_on_battery"]
        #expect(contract.keys(for: pico) == keys)
        #expect(contract.keys(profile: "pico", frameosVersion: nil) == keys)
        #expect(contract.takes("rotate", frame: pico) && !contract.takes("volume", frame: pico))

        let cloud = service(.cloud)
        let offered: Set<String> = ["rotate", "render_scale", "timezone", "debug", "deep_sleep", "deep_sleep_on_battery"]
        #expect(cloud.editableSettings(pico) == offered)
        // What its profile has no key for is not offered, never drawn disabled
        // with a firmware to wait for.
        #expect(cloud.cpuModeChoice(pico) == nil)
        #expect(cloud.soundChoice(pico) == nil && cloud.microphoneChoice(pico) == nil)
        #expect(cloud.renderOnServerChoice(pico) == nil)
        #expect(cloud.epaperWaveformChoice(pico) == nil)
        #expect(!FrameSound.present(pico, plane: .cloud) && !FrameSound.hears(pico, plane: .cloud))
        #expect(cloud.eventMapLimit(pico) == contract.maxItems("event_map", profile: "linux"))

        // The verbs it serves, and what the page offers by them.
        #expect(contract.serves("render", frame: pico) && contract.serves("reboot", frame: pico))
        #expect(contract.serves("set_settings", frame: pico) && contract.serves("scene_event", frame: pico))
        #expect(!contract.serves("set_schedule", frame: pico) && !contract.serves("assets_list", frame: pico))
        // A verb the table lists for nobody is nobody's to refuse here.
        #expect(contract.serves("no_such_verb", frame: pico))
        #expect(!cloud.offersSchedule(pico) && !cloud.offersFiles(pico) && !cloud.offersDisplayPower(pico))
        #expect(!cloud.offersLanAccess(pico) && !cloud.offersFreshMetrics(pico))
        #expect(cloud.thinClientNote(pico)?.contains("FrameOS Cloud draws this frame's scenes") == true)
        #expect(cloud.freshMetricsNote(pico)?.hasPrefix("A Pico sends a metrics sample by itself") == true)
        // No update from the plane: a .uf2 is copied onto the board.
        #expect(FrameUpdate.verb(pico, plane: .cloud) == nil)
        #expect(FrameReleases(plane: .cloud, release: "2026.12.20").offer(pico) == nil)
    }

    /// The frames there were keep what they had.
    @Test func theOtherFramesKeepTheirPages() {
        let cloud = service(.cloud), backend = service(.backend)
        let esp = Frame(raw: ["id": "a", "hardware": ["platform": "esp32-s3"], "frameos_version": "2026.12.10"])
        let pi = Frame(raw: ["id": "b", "hardware": ["platform": "raspberry-pi-64"], "frameos_version": "2026.12.10"])
        for frame in [esp, pi] {
            #expect(cloud.offersSchedule(frame) && cloud.offersFiles(frame) && cloud.offersLanAccess(frame))
            #expect(cloud.offersFreshMetrics(frame) && cloud.thinClientNote(frame) == nil && cloud.freshMetricsNote(frame) == nil)
            #expect(FrameUpdate.verb(frame, plane: .cloud) == .cloudNotify)
            #expect(!frame.isPico)
        }
        #expect(cloud.offersDisplayPower(pi) && !cloud.offersDisplayPower(esp))
        #expect(cloud.cpuModeChoice(esp) != nil && cloud.cpuModeChoice(pi) != nil)

        // A backend's Pico goes through its backend's own routes, as before:
        // the esp32 reading for what the app edits, no update from here.
        let backendPico = Frame(raw: ["id": 17, "mode": "embedded", "embedded": ["platform": "pico-2w"]])
        #expect(backendPico.isPico && backendPico.isEmbedded)
        #expect(CloudSettingsContract.profile(for: backendPico) == "esp32")
        let asBefore: Set<String> = ["rotate", "scaling_mode", "render_scale", "timezone", "frame_settings_on_screen", "debug"]
        #expect(backend.editableSettings(backendPico) == asBefore)
        #expect(backend.offersSchedule(backendPico) && backend.offersFiles(backendPico) && !backend.offersLanAccess(backendPico))
        #expect(backend.offersFreshMetrics(backendPico) && backend.thinClientNote(backendPico) == nil)
        #expect(backend.freshMetricsNote(backendPico) == nil)
        #expect(FrameUpdate.verb(backendPico, plane: .backend) == nil)
        let backendPi = Frame(raw: ["id": 1, "mode": "rpios"])
        #expect(backend.offersDisplayPower(backendPi) && !backend.offersDisplayPower(backendPico))
    }
}
