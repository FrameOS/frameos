import Foundation

/// One output a frame can sound through (`hardware.soundOutputs`, docs/audio.md "Outputs").
public struct SoundOutput: Hashable, Sendable, Identifiable {
    /// Stable: `buzzer`, `speaker`, a Pi's `alsa:<card id>`, later `bt:<address>`.
    public var id: String
    public var kind: String
    public var name: String
    /// Whether it can be heard now.
    public var present: Bool
    /// Where media / signals go now.
    public var media: Bool
    public var feedback: Bool

    public init(id: String, kind: String, name: String, present: Bool = true, media: Bool = false, feedback: Bool = false) {
        self.id = id
        self.kind = kind
        self.name = name
        self.present = present
        self.media = media
        self.feedback = feedback
    }
}

/// One input a frame can hear through (`hardware.soundInputs`, docs/audio.md "Inputs").
public struct SoundInput: Hashable, Sendable, Identifiable {
    /// Stable: an ESP32's `pdm` or `codec`, a Pi's `alsa:<card id>`.
    public var id: String
    public var kind: String
    public var name: String
    /// Whether it can hear now.
    public var present: Bool
    /// What a recording / the voice chat hears now.
    public var record: Bool
    public var voice: Bool

    public init(id: String, kind: String, name: String, present: Bool = true, record: Bool = false, voice: Bool = false) {
        self.id = id
        self.kind = kind
        self.name = name
        self.present = present
        self.record = record
        self.voice = voice
    }
}

/// A frame's sound in its settings (docs/audio.md): one volume and one mute,
/// and on a Linux frame where each kind of sound goes; the microphone's
/// switch and gain, and on a Linux frame which input hears. A port of
/// frontend/src/utils/frameSound.ts and of `frameHasSounds`
/// (utils/clickSounds.ts), which decide where the SPA shows its Sound section.
public enum FrameSound {
    /// The board presets that make sounds: a buzzer, or the codec's speaker
    /// (the SPA's SOUND_HARDWARE_PRESETS, the backend's EMBEDDED_SOUND_PRESETS).
    public static let hardwarePresets: Set<String> = [
        "seeed_reterminal_sticky", "seeed_reterminal_e1001", "seeed_reterminal_e1002", "seeed_reterminal_e1003",
        "seeed_reterminal_e1004", "waveshare_esp32_s3_photopainter", "waveshare_esp32_s3_epaper_13_3e6",
        "waveshare_esp32_s3_touch_amoled_2_06", "elecrow_crowpanel_watch_2in01", "elecrow_crowpanel_advance_2in8", "espressif_esp_mosaico",
    ]

    /// The outputs a Raspberry Pi has before it said anything (the SPA's PI_SOUND_OUTPUTS).
    public static let piOutputs: [SoundOutput] = [
        SoundOutput(id: "alsa:vc4hdmi0", kind: "hdmi", name: "HDMI 1"),
        SoundOutput(id: "alsa:vc4hdmi1", kind: "hdmi", name: "HDMI 2"),
        SoundOutput(id: "alsa:Headphones", kind: "headphones", name: "Headphone jack"),
    ]

    /// Whether the frame makes sounds, so its settings offer the volume: any
    /// Linux frame but a virtual one, and an ESP32 board that reports sounds
    /// (else its preset, or a buzzer pin someone set). Never a board whose
    /// profile takes no volume (a Pico has no speaker and no buzzer).
    public static func present(_ frame: Frame, plane: PlaneKind) -> Bool {
        if frame.hardware["platform"]?.stringValue == "virtual" { return false }
        switch plane {
        case .cloud:
            if !CloudSettingsContract.shared.takes("volume", frame: frame) { return false }
            if CloudSettingsContract.profile(for: frame) != "esp32" { return true }
            if let reported = frame.hardware["sounds"], case .bool(let sounds) = reported { return sounds }
            let preset = frame.hardware["hardwarePreset"]?.stringValueIfString ?? ""
            if hardwarePresets.contains(preset) { return true }
            return (frame["buzzer_pin"].nonNull?.intValue ?? frame.hardware["buzzerPin"]?.intValue ?? -1) >= 0
        case .backend:
            guard frame.mode == "embedded" else { return true }
            let config = frame.deviceConfig
            let preset = frame["embedded"]?["hardwarePreset"]?.stringValueIfString
                ?? config["hardwarePreset"]?.stringValueIfString ?? ""
            if hardwarePresets.contains(preset) { return true }
            return ((config["buzzerPin"].nonNull ?? config["buzzer_pin"].nonNull)?.intValue ?? -1) >= 0
        }
    }

    /// The volume, held to 0...100, 100 when unset.
    public static func volume(_ value: JSONValue?) -> Int {
        guard let number = value?.doubleValue, number.isFinite else { return 100 }
        return max(0, min(100, Int(number.rounded())))
    }

    /// The outputs the frame said it has, each once: the cloud's
    /// `hardware.soundOutputs`, else a backend's `sound.outputs`.
    public static func outputs(_ frame: Frame) -> [SoundOutput] {
        let raw = frame.hardware["soundOutputs"]?.arrayValue ?? frame["sound"]?["outputs"]?.arrayValue ?? []
        var seen = Set<String>()
        var outputs: [SoundOutput] = []
        for item in raw {
            guard let id = item["id"]?.stringValueIfString, !id.isEmpty, id.count <= 64, !seen.contains(id) else { continue }
            seen.insert(id)
            let name = item["name"]?.stringValueIfString?.trimmingCharacters(in: .whitespaces) ?? ""
            outputs.append(SoundOutput(
                id: id, kind: item["kind"]?.stringValueIfString ?? "", name: name.isEmpty ? id : name,
                present: item["present"] != .bool(false), media: item["media"] == .bool(true),
                feedback: item["feedback"] == .bool(true)
            ))
        }
        return outputs
    }

    /// A "plays on" picker's choices: Automatic, the outputs (a Pi's usual
    /// three when it reported none), "(not connected)" beside one that is
    /// not there now, and a chosen id on no list.
    public static func choices(_ outputs: [SoundOutput], chosen: String, kind: String) -> [(value: String, label: String)] {
        let list = outputs.isEmpty ? piOutputs : outputs
        let now = chosen.isEmpty ? outputs.first { kind == "media" ? $0.media : $0.feedback } : nil
        var choices: [(value: String, label: String)] = [("", now.map { "Automatic (now \($0.name))" } ?? "Automatic")]
        choices += list.map { ($0.id, $0.present ? $0.name : "\($0.name) (not connected)") }
        if !chosen.isEmpty && !choices.contains(where: { $0.value == chosen }) {
            choices.append((chosen, "\(chosen) (not seen)"))
        }
        return choices
    }

    /// `sound_route` as two ids, "" automatic.
    public static func route(_ value: JSONValue?) -> (media: String, feedback: String) {
        (routeId(value?["media"]), routeId(value?["feedback"]))
    }

    static func routeId(_ text: JSONValue?) -> String {
        guard let text = text?.stringValueIfString, text.count <= 64 else { return "" }
        return text
    }

    // MARK: the inputs (docs/audio.md "Inputs")

    /// The microphone's gain in dB (the contract's `input_gain`).
    public static let gainRange = -12...24

    /// Whether the frame hears, so its settings offer the microphone: a Linux
    /// frame that reported an input, an ESP32 board with a microphone (the
    /// SPA's `soundInput`).
    public static func hears(_ frame: Frame, plane: PlaneKind) -> Bool {
        if frame.hardware["platform"]?.stringValue == "virtual" { return false }
        switch plane {
        case .cloud:
            if !CloudSettingsContract.shared.takes("microphone_off", frame: frame) { return false }
            if CloudSettingsContract.profile(for: frame) != "esp32" { return !inputs(frame).isEmpty }
            return Microphone.present(frame, plane: .cloud) || frame.hardware["microphone"] == .bool(true)
        case .backend:
            guard frame.mode == "embedded" else { return !inputs(frame).isEmpty }
            return Microphone.present(frame, plane: .backend)
        }
    }

    /// The gain, held to -12...24 dB, 0 when unset.
    public static func gain(_ value: JSONValue?) -> Int {
        guard let number = value?.doubleValue, number.isFinite else { return 0 }
        return max(gainRange.lowerBound, min(gainRange.upperBound, Int(number.rounded())))
    }

    /// "+6 dB", "0 dB", "-3 dB".
    public static func gainLabel(_ gain: Int) -> String { "\(gain > 0 ? "+" : "")\(gain) dB" }

    /// The inputs the frame said it has, each once: the cloud's
    /// `hardware.soundInputs`, else a backend's `sound.inputs`.
    public static func inputs(_ frame: Frame) -> [SoundInput] {
        let raw = frame.hardware["soundInputs"]?.arrayValue ?? frame["sound"]?["inputs"]?.arrayValue ?? []
        var seen = Set<String>()
        var inputs: [SoundInput] = []
        for item in raw {
            guard let id = item["id"]?.stringValueIfString, !id.isEmpty, id.count <= 64, !seen.contains(id) else { continue }
            seen.insert(id)
            let name = item["name"]?.stringValueIfString?.trimmingCharacters(in: .whitespaces) ?? ""
            inputs.append(SoundInput(
                id: id, kind: item["kind"]?.stringValueIfString ?? "", name: name.isEmpty ? id : name,
                present: item["present"] != .bool(false), record: item["record"] == .bool(true),
                voice: item["voice"] == .bool(true)
            ))
        }
        return inputs
    }

    /// A "hears" picker's choices: Automatic (saying what it hears now), the
    /// inputs, "(not connected)" beside one not there now, a chosen id on no list.
    public static func inputChoices(_ inputs: [SoundInput], chosen: String, use: String) -> [(value: String, label: String)] {
        let now = chosen.isEmpty ? inputs.first { use == "record" ? $0.record : $0.voice } : nil
        var choices: [(value: String, label: String)] = [("", now.map { "Automatic (now \($0.name))" } ?? "Automatic")]
        choices += inputs.map { ($0.id, $0.present ? $0.name : "\($0.name) (not connected)") }
        if !chosen.isEmpty && !choices.contains(where: { $0.value == chosen }) {
            choices.append((chosen, "\(chosen) (not seen)"))
        }
        return choices
    }

    /// The inputs half of `sound_route`, two ids, "" automatic.
    public static func inputRoute(_ value: JSONValue?) -> (record: String, voice: String) {
        (routeId(value?["record"]), routeId(value?["voice"]))
    }

    /// The whole `sound_route` a save sends (the SPA's wholeSoundRoute): both
    /// outputs always, an input only when one is chosen.
    public static func wholeRoute(media: String, feedback: String, record: String, voice: String) -> JSONValue {
        var route: [String: JSONValue] = ["media": .string(media), "feedback": .string(feedback)]
        if !record.isEmpty { route["record"] = .string(record) }
        if !voice.isEmpty { route["voice"] = .string(voice) }
        return .object(route)
    }
}

/// "Sound" as the settings offer it (the SPA's SoundSection).
public struct SoundChoice: Sendable, Equatable {
    public var disabledReason: String?
    /// A Linux frame: where each kind of sound goes is chosen too.
    public var linux: Bool
    public var outputs: [SoundOutput]
    /// When the frame takes a change.
    public var appliedNote: String

    public static let volumeHelp = "How loud the frame is: its tones, its tap and click sounds, a video's sound and "
        + "anything a scene plays. A scene can make its own sound quieter, never louder."
    public static let mediaHelp = "Where a video's sound and other longer sounds play. Automatic picks a USB speaker "
        + "or a sound card first, then HDMI, then the headphone jack."
    public static let signalsHelp = "Where short sounds play: a scene's tones and reminders. Automatic uses the same "
        + "output as media."

    public var text: String { disabledReason ?? "\(Self.volumeHelp) \(appliedNote)" }
}

/// The microphone as the settings offer it (the SPA's MicrophoneFields).
public struct MicrophoneChoice: Sendable, Equatable {
    public var disabledReason: String?
    /// A Linux frame: which input a recording and the voice chat hear is chosen too.
    public var linux: Bool
    public var inputs: [SoundInput]
    /// When the frame takes a change.
    public var appliedNote: String

    public static let offHelp = "Nothing on the frame hears anything: no voice chat and no recording."
    public static let gainHelp = "Makes what the microphone hears louder or quieter, for a recording and the voice "
        + "chat alike. 0 dB keeps it as the board hears it."

    public var text: String { disabledReason ?? "\(Self.offHelp) \(appliedNote)" }
}
