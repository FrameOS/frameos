import Foundation
import Testing
@testable import FrameOSKit

/// The frame's sound in the settings and the volume's button actions
/// (docs/audio.md), the ports of frontend/src/utils/frameSound.ts and
/// frameEventMap.ts the SPA's shared-spa tests pin
/// (frame-sound-settings.test.tsx, frame-event-map.test.ts).
@Suite struct FrameSoundTests {
    func service(_ kind: PlaneKind) -> FrameOSService {
        let account = kind == .cloud
            ? Account(kind: .cloud, baseURL: Account.defaultCloudURL, email: "")
            : Account(kind: .backend, baseURL: URL(string: "http://b")!, email: "", projectId: 1)
        return FrameOSService(client: APIClient(account: account, credentials: AccountCredentials()))
    }

    @Test func offeredWhereTheFrameMakesSounds() throws {
        let cloud = service(.cloud)
        let pi = Frame(raw: [
            "id": "a", "frameos_version": "2026.12.7",
            "hardware": ["platform": "raspberry-pi-64", "volume": 60, "soundOutputs": [
                ["id": "alsa:vc4hdmi0", "kind": "hdmi", "name": "HDMI 1", "present": true, "media": true],
                ["id": "alsa:vc4hdmi1", "kind": "hdmi", "name": "HDMI 2", "present": false],
            ]],
        ])
        let choice = try #require(cloud.soundChoice(pi))
        #expect(choice.disabledReason == nil && choice.linux)
        #expect(cloud.volume(pi) == 60 && !cloud.muted(pi))
        #expect(FrameSound.choices(choice.outputs, chosen: "", kind: "media").map(\.label)
            == ["Automatic (now HDMI 1)", "HDMI 1", "HDMI 2 (not connected)"])
        // An older Pi: drawn, disabled.
        let old = Frame(raw: ["id": "b", "frameos_version": "2026.12.6", "hardware": ["platform": "raspberry-pi-64"]])
        #expect(cloud.soundChoice(old)?.disabledReason == "The volume needs FrameOS 2026.12.7 or newer on the frame.")
        // An ESP32 by what it reports; a virtual frame never.
        let quiet = Frame(raw: ["id": "c", "frameos_version": "2026.12.7", "hardware": ["platform": "esp32-s3", "sounds": false]])
        #expect(cloud.soundChoice(quiet) == nil)
        let sticky = Frame(raw: ["id": "d", "frameos_version": "2026.12.7",
                                 "hardware": ["platform": "esp32-s3", "hardwarePreset": "seeed_reterminal_sticky"]])
        #expect(cloud.soundChoice(sticky)?.linux == false)
        let virtual = Frame(raw: ["id": "e", "hardware": ["platform": "virtual"]])
        #expect(cloud.soundChoice(virtual) == nil)
        // A Pi that said nothing gets its usual three.
        #expect(FrameSound.choices([], chosen: "", kind: "media").map(\.value) == ["", "alsa:vc4hdmi0", "alsa:vc4hdmi1", "alsa:Headphones"])
        #expect(FrameSound.choices([], chosen: "bt:1", kind: "media").last?.label == "bt:1 (not seen)")
    }

    /// The boards that make sounds are the SPA's (utils/clickSounds.ts SOUND_HARDWARE_PRESETS).
    @Test func presetsMatchTheSpa() throws {
        let source = String(decoding: try RepoFixtures.data("frontend/src/utils/clickSounds.ts"), as: UTF8.self)
        let list = try #require(source.components(separatedBy: "SOUND_HARDWARE_PRESETS: ReadonlySet<string> = new Set([").dropFirst().first?
            .components(separatedBy: "])").first)
        let presets = Set(list.split(separator: "\n").compactMap { line -> String? in
            let text = line.trimmingCharacters(in: .whitespaces)
            guard text.hasPrefix("'") else { return nil }
            return text.split(separator: "'").first.map(String.init)
        })
        #expect(!presets.isEmpty)
        #expect(presets == FrameSound.hardwarePresets)
    }

    @Test func backendKeepsItInDeviceConfig() throws {
        let backend = service(.backend)
        let pi = Frame(raw: ["id": 5, "mode": "rpios", "device_config": ["volume": 30, "muted": true],
                             "sound": ["outputs": [["id": "alsa:Headphones", "kind": "headphones", "name": "Headphone jack"]]]])
        let choice = try #require(backend.soundChoice(pi))
        #expect(choice.linux && choice.outputs.map(\.id) == ["alsa:Headphones"])
        #expect(backend.volume(pi) == 30 && backend.muted(pi))
        let body = try #require(backend.settingsBody(pi, [
            "volume": 40, "sound_route": ["media": "alsa:Headphones", "feedback": ""],
        ]))
        #expect(body["volume"] == nil && body["sound_route"] == nil)
        #expect(body["device_config"]?["volume"] == .number(40))
        #expect(body["device_config"]?["muted"] == .bool(true))
        #expect(body["device_config"]?["soundRoute"]?["media"] == .string("alsa:Headphones"))
        // An ESP32 on a backend: by its preset or its buzzer.
        let board = Frame(raw: ["id": 6, "mode": "embedded", "device_config": ["buzzerPin": 45]])
        #expect(backend.soundChoice(board)?.linux == false)
        #expect(backend.soundChoice(Frame(raw: ["id": 7, "mode": "embedded"])) == nil)
        #expect(FrameSound.volume(.number(140)) == 100 && FrameSound.volume(nil) == 100 && FrameSound.volume(.number(-2)) == 0)
    }

    /// The microphone (docs/audio.md "Inputs"): the SPA's MicrophoneFields
    /// (frame-sound-settings.test.tsx, cloud-frame-settings-panel.test.tsx).
    @Test func microphoneWhereTheFrameHears() throws {
        let cloud = service(.cloud)
        let pi = Frame(raw: [
            "id": "a", "frameos_version": "2026.12.7",
            "hardware": ["platform": "raspberry-pi-64", "inputGain": 3, "soundRoute": ["media": "alsa:vc4hdmi0"],
                         "soundInputs": [
                            ["id": "alsa:Mic", "kind": "usb", "name": "USB microphone", "present": true, "record": true],
                            ["id": "alsa:hat", "kind": "i2s", "name": "Mic HAT", "present": false],
                         ]],
        ])
        let choice = try #require(cloud.microphoneChoice(pi))
        #expect(choice.disabledReason == nil && choice.linux && choice.inputs.map(\.id) == ["alsa:Mic", "alsa:hat"])
        #expect(cloud.inputGain(pi) == 3 && !cloud.microphoneOff(pi))
        #expect(cloud.inputRoute(pi) == (record: "", voice: "") && cloud.soundRoute(pi).media == "alsa:vc4hdmi0")
        #expect(FrameSound.inputChoices(choice.inputs, chosen: "", use: "record").map(\.label)
            == ["Automatic (now USB microphone)", "USB microphone", "Mic HAT (not connected)"])
        #expect(FrameSound.inputChoices(choice.inputs, chosen: "", use: "voice").first?.label == "Automatic")
        #expect(FrameSound.inputChoices([], chosen: "alsa:gone", use: "record").map(\.value) == ["", "alsa:gone"])
        // A Pi that said it hears nothing has no microphone to set; an older one is drawn disabled.
        #expect(cloud.microphoneChoice(Frame(raw: ["id": "b", "hardware": ["platform": "raspberry-pi-64"]])) == nil)
        let old = Frame(raw: ["id": "c", "frameos_version": "2026.12.6", "hardware": [
            "platform": "raspberry-pi-64", "soundInputs": [["id": "alsa:Mic", "kind": "usb"]],
        ]])
        #expect(cloud.microphoneChoice(old)?.disabledReason == "The microphone's settings need FrameOS 2026.12.7 or newer on the frame.")
        // An ESP32 by what it reports or its preset: no input to pick.
        let board = Frame(raw: ["id": "d", "frameos_version": "2026.12.7",
                                "hardware": ["platform": "esp32-s3", "sounds": false, "microphone": true]])
        #expect(cloud.microphoneChoice(board)?.linux == false)
        #expect(cloud.soundChoice(board) == nil)
        #expect(FrameSound.gain(.number(30)) == 24 && FrameSound.gain(nil) == 0 && FrameSound.gain(.number(-20)) == -12)
        #expect([6, 0, -3].map(FrameSound.gainLabel) == ["+6 dB", "0 dB", "-3 dB"])
        // The route goes whole: both outputs, an input only when chosen.
        #expect(FrameSound.wholeRoute(media: "", feedback: "", record: "", voice: "") == ["media": "", "feedback": ""])
        #expect(FrameSound.wholeRoute(media: "a", feedback: "", record: "", voice: "pdm")
            == ["media": "a", "feedback": "", "voice": "pdm"])
    }

    @Test func backendKeepsTheMicrophoneInDeviceConfig() throws {
        let backend = service(.backend)
        let pi = Frame(raw: ["id": 5, "mode": "rpios", "device_config": ["microphone_off": true, "inputGain": -6],
                             "sound": ["inputs": [["id": "alsa:Mic", "kind": "usb", "name": "USB microphone"]]]])
        let choice = try #require(backend.microphoneChoice(pi))
        #expect(choice.linux && choice.inputs.map(\.name) == ["USB microphone"])
        #expect(backend.microphoneOff(pi) && backend.inputGain(pi) == -6)
        let body = try #require(backend.settingsBody(pi, [
            "microphone_off": false, "input_gain": 6, "sound_route": ["media": "", "feedback": "", "record": "alsa:Mic"],
        ]))
        #expect(body["microphone_off"] == nil && body["input_gain"] == nil)
        #expect(body["device_config"]?["microphoneOff"] == .bool(false))
        #expect(body["device_config"]?["microphone_off"] == nil)
        #expect(body["device_config"]?["inputGain"] == .number(6))
        #expect(body["device_config"]?["soundRoute"]?["record"] == .string("alsa:Mic"))
        // A Pi with no inputs said: none. An ESP32 by its preset's microphone.
        #expect(backend.microphoneChoice(Frame(raw: ["id": 6, "mode": "rpios"])) == nil)
        let photopainter = Frame(raw: ["id": 7, "mode": "embedded",
                                       "embedded": ["hardwarePreset": "waveshare_esp32_s3_photopainter"]])
        #expect(backend.microphoneChoice(photopainter)?.linux == false)
        #expect(backend.microphoneChoice(Frame(raw: ["id": 8, "mode": "embedded"])) == nil)
    }

    @Test func volumeButtonActions() throws {
        let press = ButtonBinding.Gesture.button(label: "UP", action: "press")
        for kind in ["volumeUp", "volumeDown", "toggleMute"] {
            let rule = ButtonBindings.rule(ButtonBinding(gesture: press, kind: kind))
            #expect(rule["emit"] == .string(kind) && rule["as"] == .object([:]))
            #expect(ButtonBindings.binding(of: rule)?.kind == kind)
        }
        let quiet = ButtonBinding(gesture: press, kind: "setVolume", volume: 20)
        let rule = ButtonBindings.rule(quiet)
        #expect(rule["as"] == .object(["volume": .number(20)]))
        #expect(ButtonBindings.binding(of: rule) == quiet)
        #expect(ButtonBindings.actionTitle(quiet) == "Set volume: 20%")
        #expect(ButtonBindings.soundActionKinds.map { ButtonBindings.actionTitles[$0] }
            == ["Volume up", "Volume down", "Set volume", "Mute on/off"])
        // A step, a mute or a volume off the scale is the owner's own rule.
        let step: JSONValue = ["event": "button", "match": ["label": "UP", "action": "press"], "emit": "volumeUp", "as": ["step": 5]]
        #expect(ButtonBindings.binding(of: step) == nil)
        let loud: JSONValue = ["event": "button", "match": ["label": "UP", "action": "press"], "emit": "setVolume", "as": ["volume": 101]]
        #expect(ButtonBindings.binding(of: loud) == nil)
        let old = Frame(raw: ["id": "a", "frameos_version": "2026.12.6"])
        #expect(!ButtonBindings.supportsVolumeActions(old, cloud: true))
        #expect(ButtonBindings.supportsVolumeActions(Frame(raw: ["id": "b"]), cloud: false))
    }
}
